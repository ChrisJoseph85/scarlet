package main

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"os"
	"path/filepath"
	"time"

	"tailscale.com/atomicfile"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
)

// Approvals are local to one Tailscale identity. Names are display hints for offline computers,
// never the basis of access. Tag-owned nodes may all share the same synthetic user ID.
type approvals struct {
	Self    string            `json:"self"`
	Tailnet string            `json:"tailnet"`
	Peers   map[string]string `json:"peers"`
}

func sameOwner(self *ipnstate.PeerStatus, user tailcfg.UserID, tagged bool) bool {
	return user != 0 && user == self.UserID && !tagged && !self.IsTagged()
}

func (a approvals) belongsTo(st *ipnstate.Status) bool {
	return a.Self != "" && a.Self == string(st.Self.ID) && a.Tailnet != "" && a.Tailnet == tailnetSuffix(st)
}

func (a approvals) allows(st *ipnstate.Status, id string) bool {
	_, ok := a.Peers[id]
	return ok && a.belongsTo(st)
}

func (n *Node) approvalPath() string {
	return filepath.Join(n.cfg.Dir, "approved-computers.json")
}

func (n *Node) loadApprovals() error {
	b, err := os.ReadFile(n.approvalPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var saved approvals
	if err := json.Unmarshal(b, &saved); err != nil {
		return err
	}
	n.approved = saved
	return nil
}

// Only the authenticated loopback API can call this. A new approval must match the current
// network map. Revocation needs no live peer, so a lost or offline device can be removed.
func (n *Node) setApproval(ctx context.Context, id string, approve bool) (Status, error) {
	if !n.cfg.AllowTailnetPeers || id == "" || n.standalone {
		return Status{}, errors.New("computer approval is unavailable")
	}
	n.changes.Lock()
	defer n.changes.Unlock()
	n.mu.RLock()
	next := n.approved
	next.Peers = maps.Clone(next.Peers)
	n.mu.RUnlock()
	if approve {
		st, err := n.lc.Status(ctx)
		if err != nil || !n.localReady(st) || st.Self.ID == "" || string(st.Self.ID) == id {
			return Status{}, errors.New("sign in to approve this computer")
		}
		var match *ipnstate.PeerStatus
		for _, peer := range st.Peer {
			if peer == nil || string(peer.ID) != id {
				continue
			}
			if match != nil || !peer.InNetworkMap || !n.allowStatusPeer(st, peer, time.Now()) ||
				sameOwner(st.Self, peer.UserID, peer.IsTagged()) {
				return Status{}, errors.New("this computer is not eligible for approval")
			}
			match = peer
		}
		if match == nil {
			return Status{}, errors.New("this computer is no longer available")
		}
		if !next.belongsTo(st) || next.Peers == nil {
			next = approvals{Self: string(st.Self.ID), Tailnet: tailnetSuffix(st), Peers: make(map[string]string)}
		}
		next.Peers[id] = match.HostName
	} else {
		delete(next.Peers, id)
	}
	data, err := json.Marshal(next)
	if err != nil {
		return Status{}, err
	}
	// Apply revocations immediately, even if saving them fails. Never activate a grant that
	// could not be saved. Changes are serialized, and readers only see immutable snapshots.
	if !approve {
		n.mu.Lock()
		n.approved = next
		n.disconnectLocked(id)
		n.mu.Unlock()
	}
	if err := atomicfile.WriteFile(n.approvalPath(), data, 0600); err != nil {
		if !approve {
			return Status{}, errors.New("access blocked for now, but the change could not be saved for the next launch")
		}
		return Status{}, errors.New("could not save computer access")
	}
	if approve {
		n.mu.Lock()
		n.approved = next
		n.mu.Unlock()
	}
	return n.Status(ctx)
}

// An in-flight connection or identity lookup that started before a revocation cannot put the
// revoked computer back in the pool. Both directions use the same lock and revision.
func (n *Node) revision() uint64 {
	n.mu.RLock()
	defer n.mu.RUnlock()
	return n.accessRevision
}

func (n *Node) disconnectLocked(id string) {
	n.accessRevision++
	clear(n.allowedIPs)
	clear(n.whoCache)
	for conn, peer := range n.connections {
		if id == "" || peer == id {
			delete(n.connections, conn)
			if conn.cancel != nil {
				conn.cancel()
			}
			// Close the underlying socket directly. The wrapper's Close also takes n.mu.
			conn.Conn.Close()
		}
	}
}

type peerConn struct {
	net.Conn
	n      *Node
	cancel context.CancelFunc
}

func (c *peerConn) track(id string, revision uint64) bool {
	c.n.mu.Lock()
	defer c.n.mu.Unlock()
	if revision != c.n.accessRevision {
		return false
	}
	if previous, ok := c.n.connections[c]; ok && previous != id {
		return false
	}
	c.n.connections[c] = id
	return true
}

func (c *peerConn) Close() error {
	c.n.mu.Lock()
	delete(c.n.connections, c)
	if c.cancel != nil {
		c.cancel()
	}
	c.n.mu.Unlock()
	return c.Conn.Close()
}

func (c *peerConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return c.Close()
}

// Tracking the underlying connection also covers idle keep-alives and hijacked WebSockets.
type peerListener struct {
	net.Listener
	n *Node
}

func (l peerListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &peerConn{Conn: conn, n: l.n}, nil
}

type connKey struct{}
