// Command scarlet-net links Scarlet on the editor's computers through their own Tailscale account, with Tailscale's
// open-source tsnet built in, so no Tailscale app is needed. The engine starts it and talks to it on loopback.
//
// Environment:
//
//	SCARLET_NET_DIR          where this computer's Tailscale identity is kept (inside the Scarlet library)
//	SCARLET_NET_HOSTNAME     the name this computer has in the editor's Tailscale account ("scarlet-mac-studio")
//	SCARLET_NET_TOKEN        the secret the engine and this helper share; every loopback call carries it
//	SCARLET_NET_FORWARD      the engine's link server, where calls from the editor's other computers go
//	SCARLET_NET_CONTROL_URL          a coordination server other than Tailscale's (tests only)
//	SCARLET_NET_ALLOW_TAILNET_PEERS  set to "1" to discover additional Scarlet computers for individual approval
//
// It prints {"port":N} once its loopback API listens, and exits when its standard input closes.
//
// By default, only computers signed in to the same Tailscale account reach the engine: every incoming request is
// checked with WhoIs, and reaches the engine with X-Scarlet-Computer (which computer) and X-Scarlet-Net (the shared
// token). When SCARLET_NET_ALLOW_TAILNET_PEERS=1 is set at startup, non-shared Scarlet peers in the local tailnet
// can connect once both computers approve each other and Tailscale grants permit it.
package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"scarlet/net/internal/artifacts"

	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netns"
	"tailscale.com/net/tsaddr"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/types/key"
	"tailscale.com/util/dnsname"
)

// LinkPort is where every Scarlet listens inside the editor's Tailscale account.
const LinkPort = 43872

// Prefix starts the Tailscale name of every Scarlet, so other devices in the account are never listed or reached.
const Prefix = "scarlet-"

type Config struct {
	Dir, Hostname, Token, Forward, ControlURL string
	AllowTailnetPeers                         bool
	Logf                                      func(string, ...any)
}

// parseAllowTailnetPeers enables opt-in same-tailnet peer authorization only for the literal value "1".
func parseAllowTailnetPeers(raw string) bool {
	return raw == "1"
}

type localClient interface {
	Status(context.Context) (*ipnstate.Status, error)
	StatusWithoutPeers(context.Context) (*ipnstate.Status, error)
	StartLoginInteractive(context.Context) error
	Logout(context.Context) error
	WhoIs(context.Context, string) (*apitype.WhoIsResponse, error)
	WhoIsNodeKey(context.Context, key.NodePublic) (*apitype.WhoIsResponse, error)
}

var _ localClient = (*local.Client)(nil)

type whoEntry struct {
	conn      *peerConn
	stableID  string
	keyExpiry time.Time
	checkedAt time.Time
}

type Node struct {
	cfg        Config
	srv        *tsnet.Server
	lc         localClient
	ln         net.Listener
	dialTSNet  func(context.Context, string, string) (net.Conn, error)
	standalone bool

	mu                 sync.RWMutex
	changes            sync.Mutex
	approved           approvals
	accessRevision     uint64
	standaloneSignedIn bool
	selfID             string
	connections        map[*peerConn]string
	allowedIPs         map[string]struct{}
	allowedUntil       time.Time
	whoCache           map[string]whoEntry
	direct             directState
}

type Peer struct {
	ID               string     `json:"id"`
	Approved         bool       `json:"approved"`
	RequiresApproval bool       `json:"requiresApproval"`
	Name             string     `json:"name"`
	IPs              []string   `json:"ips"`
	Online           bool       `json:"online"`
	LastSeen         *time.Time `json:"lastSeen,omitempty"`
	OS               string     `json:"os,omitempty"`
	// Active connection path to this peer, when traffic has established one: "local", "direct", or "relay".
	Route string `json:"route,omitempty"`
	// DERP relay region code (e.g. "sfo") when Route is "relay" via Tailscale's relay servers.
	Relay string `json:"relay,omitempty"`
}

// peerRoute classifies how traffic currently reaches a peer: direct on the local network ("local"),
// direct peer-to-peer over the internet ("direct"), or through a relay ("relay"). Idle peers report "".
func peerRoute(p *ipnstate.PeerStatus) (string, string) {
	if p == nil {
		return "", ""
	}
	if p.CurAddr != "" {
		if ap, err := netip.ParseAddrPort(p.CurAddr); err == nil {
			addr := ap.Addr().Unmap()
			if addr.IsPrivate() || addr.IsLinkLocalUnicast() || addr.IsLoopback() {
				return "local", ""
			}
		}
		return "direct", ""
	}
	if p.PeerRelay != "" {
		return "relay", ""
	}
	if p.Active && p.Relay != "" {
		return "relay", p.Relay
	}
	return "", ""
}

type Status struct {
	TailnetEnabled bool   `json:"tailnetEnabled,omitempty"`
	State          string `json:"state"`
	AuthURL        string `json:"authURL,omitempty"`
	Account        string `json:"account,omitempty"`
	Self           *Peer  `json:"self,omitempty"`
	Peers          []Peer `json:"peers"`
}

// validateControlURL restricts custom coordination server overrides (used only by tests) to loopback addresses,
// preventing environment injection from redirecting a user's tailnet identity to a remote control server.
func validateControlURL(raw string) error {
	if raw == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("SCARLET_NET_CONTROL_URL must be an http(s) loopback URL")
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" {
		return nil
	}
	if ip, err := netip.ParseAddr(host); err == nil && ip.IsLoopback() {
		return nil
	}
	return errors.New("SCARLET_NET_CONTROL_URL must target a loopback address")
}

func Start(cfg Config) (*Node, error) {
	if err := validateControlURL(cfg.ControlURL); err != nil {
		return nil, err
	}
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	var initialDirect *DirectConfig
	if cfg.Dir != "" {
		if loaded, _, err := readDirectConfigFile(filepath.Join(cfg.Dir, directConfigFile)); err == nil {
			initialDirect = loaded
		} else if !errors.Is(err, os.ErrNotExist) {
			log.Printf("scarlet-net: ignoring invalid %s: %v", filepath.Join(cfg.Dir, directConfigFile), err)
		}
	}
	if initialDirect != nil && initialDirect.Standalone {
		n := &Node{
			cfg:                cfg,
			standalone:         true,
			standaloneSignedIn: true,
			allowedIPs:         map[string]struct{}{},
			connections:        make(map[*peerConn]string),
			whoCache:           map[string]whoEntry{},
		}
		if initialDirect.SelfNode != "" {
			n.setSelfID(initialDirect.SelfNode)
		}
		n.syncDirectServer()
		log.Printf("scarlet-net: standalone direct mode active (tailscale disabled)")
		return n, nil
	}
	if disable, reason := shouldDisableNetns(initialDirect); disable {
		netns.SetEnabled(false)
		log.Printf("scarlet-net: disabled netns socket binding (%s)", reason)
	}
	srv := &tsnet.Server{Dir: cfg.Dir, Hostname: cfg.Hostname, ControlURL: cfg.ControlURL, Logf: cfg.Logf, UserLogf: cfg.Logf}
	if err := srv.Start(); err != nil {
		return nil, err
	}
	lc, err := srv.LocalClient()
	if err != nil {
		srv.Close()
		return nil, err
	}
	ln, err := srv.Listen("tcp", fmt.Sprintf(":%d", LinkPort))
	if err != nil {
		srv.Close()
		return nil, err
	}
	n := &Node{
		cfg:         cfg,
		srv:         srv,
		lc:          lc,
		ln:          ln,
		dialTSNet:   srv.Dial,
		allowedIPs:  map[string]struct{}{},
		connections: make(map[*peerConn]string),
		whoCache:    map[string]whoEntry{},
	}
	if cfg.AllowTailnetPeers {
		if err := n.loadApprovals(); err != nil {
			srv.Close()
			return nil, errors.New("could not read approved computers")
		}
	}
	n.syncDirectServer()
	go n.serve()
	return n, nil
}

func (n *Node) Close() error {
	n.closeDirect()
	n.clearCaches()
	if n.srv == nil {
		return nil
	}
	return n.srv.Close()
}

func (n *Node) clearCaches() {
	n.mu.Lock()
	n.disconnectLocked("")
	n.mu.Unlock()
}

func (n *Node) cacheAllowedPeers(peers []Peer) {
	ips := make(map[string]struct{}, len(peers)*2)
	for _, p := range peers {
		for _, ip := range p.IPs {
			ips[ip] = struct{}{}
		}
	}
	n.mu.Lock()
	n.allowedIPs = ips
	n.allowedUntil = time.Now().Add(30 * time.Second)
	n.mu.Unlock()
}

func (n *Node) isCachedAllowedIP(host string) bool {
	n.mu.RLock()
	defer n.mu.RUnlock()
	if time.Now().After(n.allowedUntil) {
		return false
	}
	_, ok := n.allowedIPs[host]
	return ok
}

func tailnetSuffix(st *ipnstate.Status) string {
	if st == nil {
		return ""
	}
	var suffix string
	if st.CurrentTailnet != nil && st.CurrentTailnet.MagicDNSSuffix != "" {
		suffix = st.CurrentTailnet.MagicDNSSuffix
	} else if st.MagicDNSSuffix != "" {
		suffix = st.MagicDNSSuffix
	} else if st.Self != nil && st.Self.DNSName != "" {
		trimmed := strings.Trim(st.Self.DNSName, ".")
		if _, rest, ok := strings.Cut(trimmed, "."); ok {
			suffix = rest
		}
	}
	return strings.ToLower(strings.Trim(suffix, "."))
}

func isLocalTailnetName(peerDNSName, suffix string) bool {
	suffix = strings.ToLower(strings.Trim(suffix, "."))
	name := strings.ToLower(strings.TrimSuffix(peerDNSName, "."))
	if suffix == "" || name == "" {
		return false
	}
	if !dnsname.HasSuffix(name, suffix) {
		return false
	}
	base := dnsname.TrimSuffix(name, suffix)
	return base != "" && !strings.Contains(base, ".")
}

type peerCheck struct {
	stableID   tailcfg.StableNodeID
	hostName   string
	dnsName    string
	userID     tailcfg.UserID
	tagged     bool
	sharerID   tailcfg.UserID
	shareeNode bool
	expired    bool
	keyExpiry  time.Time
}

func (n *Node) localReady(st *ipnstate.Status) bool {
	if st == nil || st.Self == nil || st.BackendState != "Running" {
		return false
	}
	if !n.cfg.AllowTailnetPeers && st.Self.UserID == 0 {
		return false
	}
	return true
}

func (n *Node) allowPeer(self *ipnstate.Status, peer peerCheck, now time.Time) bool {
	if !n.localReady(self) {
		return false
	}
	if peer.stableID == "" || peer.expired || (!peer.keyExpiry.IsZero() && peer.keyExpiry.Before(now)) {
		return false
	}
	if !strings.HasPrefix(strings.ToLower(peer.hostName), Prefix) {
		return false
	}
	if n.cfg.AllowTailnetPeers {
		if peer.shareeNode || peer.sharerID != 0 {
			return false
		}
		return isLocalTailnetName(peer.dnsName, tailnetSuffix(self))
	}
	return sameOwner(self.Self, peer.userID, peer.tagged)
}

func (n *Node) allowStatusPeer(st *ipnstate.Status, p *ipnstate.PeerStatus, now time.Time) bool {
	if p == nil {
		return false
	}
	var keyExpiry time.Time
	if p.KeyExpiry != nil {
		keyExpiry = *p.KeyExpiry
	}
	return n.allowPeer(st, peerCheck{
		stableID:   p.ID,
		hostName:   p.HostName,
		dnsName:    p.DNSName,
		userID:     p.UserID,
		tagged:     p.IsTagged(),
		sharerID:   p.AltSharerUserID,
		shareeNode: p.ShareeNode,
		expired:    p.Expired,
		keyExpiry:  keyExpiry,
	}, now)
}

func (n *Node) Status(ctx context.Context) (Status, error) {
	n.syncDirectServer()
	if n.standalone {
		return n.standaloneStatus(), nil
	}
	st, err := n.lc.Status(ctx)
	if err != nil {
		return Status{}, err
	}
	if st.Self != nil && st.Self.ID != "" {
		n.setSelfID(string(st.Self.ID))
	}
	out := Status{TailnetEnabled: n.cfg.AllowTailnetPeers, State: st.BackendState, AuthURL: st.AuthURL, Peers: []Peer{}}
	if !n.localReady(st) {
		n.clearCaches()
		return out, nil
	}
	if user := st.Self.UserID; user != 0 {
		if profile, ok := st.User[user]; ok {
			out.Account = profile.LoginName
		}
	}
	view := func(id tailcfg.StableNodeID, host, os string, ips []netip.Addr, online bool, seen *time.Time) Peer {
		p := Peer{ID: string(id), Name: host, OS: os, Online: online, IPs: []string{}}
		for _, ip := range ips {
			p.IPs = append(p.IPs, ip.String())
		}
		if seen != nil && !seen.IsZero() {
			p.LastSeen = seen
		}
		return p
	}
	self := view(st.Self.ID, st.Self.HostName, st.Self.OS, st.Self.TailscaleIPs, true, nil)
	self.Approved = true
	out.Self = &self
	n.mu.RLock()
	saved := n.approved
	n.mu.RUnlock()
	// Each update replaces the saved map rather than mutating it.
	seenIDs := make(map[string]bool)
	now := time.Now()
	for _, p := range st.Peer {
		if !n.allowStatusPeer(st, p, now) {
			continue
		}
		seen := p.LastSeen
		peer := view(p.ID, p.HostName, p.OS, p.TailscaleIPs, p.Online, &seen)
		peer.RequiresApproval = !sameOwner(st.Self, p.UserID, p.IsTagged())
		peer.Approved = !peer.RequiresApproval || saved.allows(st, peer.ID)
		seenIDs[peer.ID] = true
		peer.Route, peer.Relay = peerRoute(p)
		out.Peers = append(out.Peers, peer)
	}
	if !n.cfg.AllowTailnetPeers {
		n.cacheAllowedPeers(out.Peers)
	} else if saved.belongsTo(st) {
		for id, name := range saved.Peers {
			if !seenIDs[id] {
				out.Peers = append(out.Peers, Peer{ID: id, Name: name, IPs: []string{}, RequiresApproval: true, Approved: true})
			}
		}
	}
	return out, nil
}

// Login starts Tailscale's sign-in and waits for the address the editor opens in the browser.
func (n *Node) Login(ctx context.Context) (Status, error) {
	if n.standalone {
		n.mu.Lock()
		n.standaloneSignedIn = true
		n.mu.Unlock()
		return n.Status(ctx)
	}
	st, err := n.Status(ctx)
	if err != nil || st.State == "Running" {
		return st, err
	}
	if st.AuthURL == "" {
		if err := n.lc.StartLoginInteractive(ctx); err != nil {
			return st, err
		}
	}
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if st, err = n.Status(ctx); err != nil || st.AuthURL != "" || st.State == "Running" {
			return st, err
		}
		select {
		case <-ctx.Done():
			return st, ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return st, errors.New("Tailscale didn't offer a sign-in page. Check the internet connection and try again.")
}

func (n *Node) Logout(ctx context.Context) (Status, error) {
	n.changes.Lock()
	defer n.changes.Unlock()
	n.mu.Lock()
	n.approved = approvals{}
	n.standaloneSignedIn = false
	n.disconnectLocked("")
	n.mu.Unlock()
	if n.standalone {
		return n.Status(ctx)
	}
	if err := os.Remove(n.approvalPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return Status{}, errors.New("could not clear approved computers")
	}
	if err := n.lc.Logout(ctx); err != nil {
		return Status{}, err
	}
	return n.Status(ctx)
}

func enableKeepAlive(conn net.Conn) {
	type keepAliver interface {
		SetKeepAlive(bool) error
		SetKeepAlivePeriod(time.Duration) error
	}
	if ka, ok := conn.(keepAliver); ok {
		_ = ka.SetKeepAlive(true)
		_ = ka.SetKeepAlivePeriod(20 * time.Second)
	}
}

// Dial uses only a current, approved peer address when cross-owner discovery is enabled.
func (n *Node) Dial(ctx context.Context, addr string) (net.Conn, error) {
	return n.dialPeer(ctx, addr, "")
}

func (n *Node) dialPeer(ctx context.Context, addr, expectedID string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || port != fmt.Sprint(LinkPort) {
		return nil, errors.New("not a Scarlet address")
	}
	revision := n.revision()
	id := ""
	if n.cfg.AllowTailnetPeers || !n.isCachedAllowedIP(host) {
		st, err := n.Status(ctx)
		if err != nil {
			return nil, err
		}
		for _, p := range st.Peers {
			if slices.Contains(p.IPs, host) {
				if id != "" || !p.Approved || (expectedID != "" && p.ID != expectedID) {
					return nil, errors.New("computer is not approved at this address")
				}
				id = p.ID
			}
		}
		if id == "" {
			return nil, errors.New("not an approved Scarlet computer")
		}
	}
	peerID := expectedID
	if peerID == "" {
		peerID = id
	}
	var conn net.Conn
	if directConn, ok := n.dialDirect(ctx, host, peerID); ok {
		conn = directConn
	} else if n.standalone {
		return nil, errors.New("direct peer unreachable")
	} else {
		dialTSNet := n.dialTSNet
		if dialTSNet == nil && n.srv != nil {
			dialTSNet = n.srv.Dial
		}
		if dialTSNet == nil {
			return nil, errors.New("tailscale dialer unavailable")
		}
		conn, err = dialTSNet(ctx, "tcp", addr)
		if err != nil {
			return nil, err
		}
	}
	enableKeepAlive(conn)
	if !n.cfg.AllowTailnetPeers {
		return conn, nil
	}
	tracked := &peerConn{Conn: conn, n: n}
	if !tracked.track(id, revision) {
		conn.Close()
		return nil, errors.New("computer access changed")
	}
	return tracked, nil
}

// Tailscale's address lookup requires a user profile, which a tagged node with user ID zero lacks.
// Match the tsnet socket's address to exactly one live network-map entry, then ask Tailscale to
// verify that node by key. Never accept a subnet route, a stale discovery result or a claimed ID.
func (n *Node) taggedCaller(ctx context.Context, remoteAddr string) (*apitype.WhoIsResponse, error) {
	addr, err := netip.ParseAddrPort(remoteAddr)
	if err != nil || !tsaddr.IsTailscaleIP(addr.Addr()) {
		return nil, local.ErrPeerNotFound
	}
	ip := addr.Addr().Unmap()
	st, err := n.lc.Status(ctx)
	if err != nil || !n.localReady(st) {
		return nil, local.ErrPeerNotFound
	}
	var peer *ipnstate.PeerStatus
	for pub, p := range st.Peer {
		if p == nil || !slices.Contains(p.TailscaleIPs, ip) {
			continue
		}
		if peer != nil || pub.IsZero() || pub != p.PublicKey || !p.InNetworkMap ||
			p.UserID != 0 || !p.IsTagged() || !n.allowStatusPeer(st, p, time.Now()) {
			return nil, local.ErrPeerNotFound
		}
		peer = p
	}
	if peer == nil {
		return nil, local.ErrPeerNotFound
	}
	who, err := n.lc.WhoIsNodeKey(ctx, peer.PublicKey)
	if err != nil || who == nil || who.Node == nil || who.Node.Key != peer.PublicKey ||
		who.Node.StableID != peer.ID || who.Node.User != 0 || !who.Node.IsTagged() ||
		!slices.Contains(who.Node.Addresses, netip.PrefixFrom(ip, ip.BitLen())) {
		return nil, local.ErrPeerNotFound
	}
	return who, nil
}

func (n *Node) authorizeRemote(ctx context.Context, remoteAddr string) (string, bool) {
	now := time.Now()
	n.mu.RLock()
	revision := n.accessRevision
	cached, ok := n.whoCache[remoteAddr]
	n.mu.RUnlock()
	// An IP and port can be reused by a new connection. An approval must never cross sockets.
	conn, _ := ctx.Value(connKey{}).(*peerConn)
	cacheMatches := !n.cfg.AllowTailnetPeers || (conn != nil && cached.conn == conn)
	if ok && cacheMatches && now.Sub(cached.checkedAt) < 15*time.Second &&
		(cached.keyExpiry.IsZero() || cached.keyExpiry.After(now)) {
		return cached.stableID, true
	}

	whoCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	who, err := n.lc.WhoIs(whoCtx, remoteAddr)
	if n.cfg.AllowTailnetPeers && errors.Is(err, local.ErrPeerNotFound) {
		who, err = n.taggedCaller(whoCtx, remoteAddr)
	}
	self, serr := n.lc.StatusWithoutPeers(whoCtx)
	cancel()
	now = time.Now()
	if err != nil || serr != nil || who == nil || who.Node == nil || !who.Node.Hostinfo.Valid() ||
		!n.allowPeer(self, peerCheck{
			stableID:   who.Node.StableID,
			hostName:   who.Node.Hostinfo.Hostname(),
			dnsName:    who.Node.Name,
			userID:     who.Node.User,
			tagged:     who.Node.IsTagged(),
			sharerID:   who.Node.Sharer,
			shareeNode: who.Node.Hostinfo.ShareeNode(),
			expired:    who.Node.Expired,
			keyExpiry:  who.Node.KeyExpiry,
		}, now) {
		n.mu.Lock()
		delete(n.whoCache, remoteAddr)
		n.mu.Unlock()
		return "", false
	}

	stableID := string(who.Node.StableID)
	n.mu.Lock()
	if revision != n.accessRevision || (!sameOwner(self.Self, who.Node.User, who.Node.IsTagged()) &&
		!n.approved.allows(self, stableID)) {
		n.mu.Unlock()
		return "", false
	}
	if len(n.whoCache) >= 256 {
		n.whoCache = map[string]whoEntry{}
	}
	n.whoCache[remoteAddr] = whoEntry{conn: conn, stableID: stableID, keyExpiry: who.Node.KeyExpiry, checkedAt: now}
	n.mu.Unlock()
	return stableID, true
}

func (n *Node) linkHandler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Del("X-Scarlet-Net")
		r.Header.Del("X-Scarlet-Computer")
		revision := n.revision()
		stableID, ok := n.authorizeRemote(r.Context(), r.RemoteAddr)
		conn, _ := r.Context().Value(connKey{}).(*peerConn)
		if !ok || (conn != nil && !conn.track(stableID, revision)) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		r.Header.Set("X-Scarlet-Computer", stableID)
		next.ServeHTTP(w, r)
	})
}

func (n *Node) forwardProxy() *httputil.ReverseProxy {
	target := &url.URL{Scheme: "http", Host: n.cfg.Forward}
	return &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target)
			r.Out.Host = r.In.Host
			r.Out.Header.Set("X-Scarlet-Net", n.cfg.Token)
			r.Out.Header.Set("X-Scarlet-Computer", r.In.Header.Get("X-Scarlet-Computer"))
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			http.Error(w, "Scarlet isn't answering", http.StatusBadGateway)
		},
	}
}

// serve answers the other computers: each request goes on to the engine's link server, tagged with the computer it
// came from and the shared token, once WhoIs confirms that computer is allowed to reach this Scarlet.
func (n *Node) serve() {
	proxy := n.forwardProxy()
	srv := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       5 * time.Minute,
		Handler:           n.linkHandler(proxy),
	}
	if n.cfg.AllowTailnetPeers {
		srv.ConnContext = func(ctx context.Context, conn net.Conn) context.Context {
			tracked := conn.(*peerConn)
			ctx, tracked.cancel = context.WithCancel(ctx)
			return context.WithValue(ctx, connKey{}, tracked)
		}
		srv.Serve(peerListener{n.ln, n})
		return
	}
	srv.Serve(n.ln)
}

func pipe(a, b net.Conn) {
	done := make(chan struct{}, 2)
	copyHalf := func(dst, src net.Conn) {
		io.Copy(dst, src)
		if c, ok := dst.(interface{ CloseWrite() error }); ok {
			c.CloseWrite()
		} else {
			dst.Close()
		}
		done <- struct{}{}
	}
	go copyHalf(a, b)
	go copyHalf(b, a)
	<-done
	<-done
	a.Close()
	b.Close()
}

// Handler is the loopback API the engine calls: GET /status, POST /login, POST /logout, and CONNECT to a Scarlet.
func (n *Node) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if subtle.ConstantTimeCompare([]byte(auth), []byte(n.cfg.Token)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		reply := func(st Status, err error) {
			w.Header().Set("Content-Type", "application/json")
			if err != nil {
				w.WriteHeader(http.StatusBadGateway)
				json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": "tailscale", "message": err.Error()}})
				return
			}
			json.NewEncoder(w).Encode(st)
		}
		switch {
		case r.Method == http.MethodConnect:
			ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
			expectedID := r.Header.Get("X-Scarlet-Node")
			if n.cfg.AllowTailnetPeers && expectedID == "" {
				cancel()
				http.Error(w, "missing computer identity", http.StatusForbidden)
				return
			}
			peer, err := n.dialPeer(ctx, r.Host, expectedID)
			cancel()
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				peer.Close()
				http.Error(w, "unsupported", http.StatusInternalServerError)
				return
			}
			local, rw, err := hj.Hijack()
			if err != nil {
				peer.Close()
				return
			}
			rw.WriteString("HTTP/1.1 200 Connection established\r\n\r\n")
			rw.Flush()
			if buffered := rw.Reader.Buffered(); buffered > 0 {
				head, _ := rw.Reader.Peek(buffered)
				peer.Write(head)
			}
			pipe(local, peer)
		case r.Method == http.MethodGet && r.URL.Path == "/status":
			reply(n.Status(r.Context()))
		case r.Method == http.MethodPost && (r.URL.Path == "/approve" || r.URL.Path == "/revoke"):
			reply(n.setApproval(r.Context(), r.URL.Query().Get("id"), r.URL.Path == "/approve"))
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			reply(n.Login(r.Context()))
		case r.Method == http.MethodPost && r.URL.Path == "/logout":
			reply(n.Logout(r.Context()))
		default:
			http.NotFound(w, r)
		}
	})
}

func main() {
	// The packaged engine uses this existing signed binary for confined file
	// operations. This mode never starts the network or reads its credentials.
	if len(os.Args) > 1 && os.Args[1] == "artifact" {
		if err := artifacts.Run(os.Args[2:], os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	cfg := Config{
		Dir:               os.Getenv("SCARLET_NET_DIR"),
		Hostname:          os.Getenv("SCARLET_NET_HOSTNAME"),
		Token:             os.Getenv("SCARLET_NET_TOKEN"),
		Forward:           os.Getenv("SCARLET_NET_FORWARD"),
		ControlURL:        os.Getenv("SCARLET_NET_CONTROL_URL"),
		AllowTailnetPeers: parseAllowTailnetPeers(os.Getenv("SCARLET_NET_ALLOW_TAILNET_PEERS")),
	}
	if cfg.Dir == "" || cfg.Hostname == "" || len(cfg.Token) < 32 || cfg.Forward == "" {
		log.Fatal("scarlet-net is started by Scarlet's engine")
	}
	// Tailscale's own log upload stays off: what happens on the editor's computers stays there.
	os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	if os.Getenv("SCARLET_NET_VERBOSE") != "" {
		cfg.Logf = log.Printf
	}
	if err := os.MkdirAll(cfg.Dir, 0o700); err != nil {
		log.Fatal(err)
	}
	node, err := Start(cfg)
	if err != nil {
		log.Fatal(err)
	}
	api, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	apiServer := &http.Server{
		Handler:           node.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	go apiServer.Serve(api)
	json.NewEncoder(os.Stdout).Encode(map[string]int{"port": api.Addr().(*net.TCPAddr).Port})
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	gone := make(chan struct{})
	go func() {
		io.Copy(io.Discard, bufio.NewReader(os.Stdin))
		close(gone)
	}()
	select {
	case <-stop:
	case <-gone:
	}
	node.Close()
}
