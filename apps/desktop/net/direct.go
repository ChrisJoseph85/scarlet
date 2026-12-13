package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	directConfigFile       = "direct.json"
	directAuthHeader       = "X-Scarlet-Direct-Auth"
	directNodeHeader       = "X-Scarlet-Direct-Node"
	directConnectTimeout   = 400 * time.Millisecond
	directHandshakeTimeout = 1 * time.Second
)

// DirectSelf describes the local node identity when running in standalone direct mode.
type DirectSelf struct {
	ID   string   `json:"id,omitempty"`
	Name string   `json:"name,omitempty"`
	IPs  []string `json:"ips,omitempty"`
	OS   string   `json:"os,omitempty"`
}

// DirectPeer maps a linked Scarlet node (by stable Tailscale node ID and/or Tailscale IPs)
// to one or more direct TCP endpoints (such as USB ADB port forwards like "127.0.0.1:43873").
type DirectPeer struct {
	Node      string   `json:"node"`
	Name      string   `json:"name,omitempty"`
	IPs       []string `json:"ips,omitempty"`
	OS        string   `json:"os,omitempty"`
	Endpoints []string `json:"endpoints"`
}

type directPeerList []DirectPeer

func (l *directPeerList) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*l = nil
		return nil
	}
	if trimmed[0] == '[' {
		var list []DirectPeer
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return err
		}
		*l = list
		return nil
	}
	var byNode map[string]DirectPeer
	if err := json.Unmarshal(trimmed, &byNode); err != nil {
		return err
	}
	list := make([]DirectPeer, 0, len(byNode))
	for node, peer := range byNode {
		if peer.Node == "" {
			peer.Node = node
		}
		list = append(list, peer)
	}
	*l = list
	return nil
}

// DirectConfig is loaded optionally from <SCARLET_NET_DIR>/direct.json.
// When absent, scarlet-net behaves identically to stock tsnet-only mode.
type DirectConfig struct {
	Standalone   bool           `json:"standalone,omitempty"`
	Self         *DirectSelf    `json:"self,omitempty"`
	Listen       string         `json:"listen,omitempty"`
	Secret       string         `json:"secret,omitempty"`
	SelfNode     string         `json:"selfNode,omitempty"`
	DisableNetns *bool          `json:"disableNetns,omitempty"`
	Peers        directPeerList `json:"peers,omitempty"`
}

func (c *DirectConfig) normalize() {
	c.Listen = strings.TrimSpace(c.Listen)
	c.SelfNode = strings.TrimSpace(c.SelfNode)
	if c.Self != nil {
		c.Self.ID = strings.TrimSpace(c.Self.ID)
		c.Self.Name = strings.TrimSpace(c.Self.Name)
		c.Self.OS = strings.TrimSpace(c.Self.OS)
		for i := range c.Self.IPs {
			c.Self.IPs[i] = strings.TrimSpace(c.Self.IPs[i])
		}
		if c.SelfNode == "" && c.Self.ID != "" {
			c.SelfNode = c.Self.ID
		}
	}
	for i := range c.Peers {
		c.Peers[i].Node = strings.TrimSpace(c.Peers[i].Node)
		c.Peers[i].Name = strings.TrimSpace(c.Peers[i].Name)
		c.Peers[i].OS = strings.TrimSpace(c.Peers[i].OS)
		for j := range c.Peers[i].IPs {
			c.Peers[i].IPs[j] = strings.TrimSpace(c.Peers[i].IPs[j])
		}
		for j := range c.Peers[i].Endpoints {
			c.Peers[i].Endpoints[j] = strings.TrimSpace(c.Peers[i].Endpoints[j])
		}
	}
}

func readDirectConfigFile(path string) (*DirectConfig, os.FileInfo, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, err
	}
	var cfg DirectConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, info, err
	}
	cfg.normalize()
	return &cfg, info, nil
}

func parseCapEff(status []byte) (uint64, bool) {
	for _, line := range strings.Split(string(status), "\n") {
		if !strings.HasPrefix(line, "CapEff:") {
			continue
		}
		hexStr := strings.TrimSpace(strings.TrimPrefix(line, "CapEff:"))
		v, err := strconv.ParseUint(hexStr, 16, 64)
		if err != nil {
			return 0, false
		}
		return v, true
	}
	return 0, false
}

func shouldDisableNetnsFor(goos string, uid int, statusBytes []byte, routeErr error, bindErr error, explicit *bool) (bool, string) {
	if explicit != nil {
		return *explicit, "direct.json disableNetns"
	}
	if goos != "linux" {
		return false, ""
	}
	const (
		capNetAdmin = uint64(1) << 12
		capNetRaw   = uint64(1) << 13
	)
	capEff, hasCap := parseCapEff(statusBytes)
	hasBindCap := hasCap && (capEff&(capNetAdmin|capNetRaw)) != 0
	bindPermErr := errors.Is(bindErr, syscall.EPERM) || errors.Is(bindErr, syscall.EACCES)

	if uid == 0 && (!hasBindCap || routeErr != nil || bindPermErr) {
		if bindPermErr {
			return true, "uid 0 without SO_BINDTODEVICE permission (proot/container)"
		}
		if !hasBindCap {
			return true, "uid 0 without CAP_NET_ADMIN/CAP_NET_RAW (proot/container)"
		}
		return true, "uid 0 with unreadable /proc/net/route (proot/container)"
	}
	if routeErr != nil && bindPermErr {
		return true, "unreadable /proc/net/route and SO_BINDTODEVICE not permitted"
	}
	return false, ""
}

func shouldDisableNetns(direct *DirectConfig) (bool, string) {
	var explicit *bool
	if direct != nil {
		explicit = direct.DisableNetns
	}
	if runtime.GOOS != "linux" || explicit != nil {
		return shouldDisableNetnsFor(runtime.GOOS, os.Getuid(), nil, nil, nil, explicit)
	}
	statusBytes, _ := os.ReadFile("/proc/self/status")
	f, routeErr := os.Open("/proc/net/route")
	if f != nil {
		f.Close()
	}
	bindErr := probeBindToDevice()
	return shouldDisableNetnsFor(runtime.GOOS, os.Getuid(), statusBytes, routeErr, bindErr, nil)
}

type directNodeKey struct{}

type directAuthedConn struct {
	net.Conn
	nodeID string
}

type prefixConn struct {
	net.Conn
	r io.Reader
}

func (c *prefixConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}

func (c *prefixConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return c.Close()
}

type channelListener struct {
	addr net.Addr
	ch   chan net.Conn
	done chan struct{}
	once sync.Once
}

func newChannelListener(addr net.Addr) *channelListener {
	return &channelListener{
		addr: addr,
		ch:   make(chan net.Conn, 16),
		done: make(chan struct{}),
	}
}

func (l *channelListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.ch:
		return conn, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *channelListener) Close() error {
	l.once.Do(func() {
		close(l.done)
	})
	return nil
}

func (l *channelListener) Addr() net.Addr {
	return l.addr
}

func (l *channelListener) enqueue(conn net.Conn) bool {
	select {
	case <-l.done:
		return false
	case l.ch <- conn:
		return true
	}
}

type directState struct {
	mu          sync.Mutex
	loaded      bool
	present     bool
	modTime     time.Time
	size        int64
	cfg         *DirectConfig
	listenAddr  string
	ln          net.Listener
	httpSrv     *http.Server
	tunnelLn    *channelListener
	tunnelSrv   *http.Server
	closed      bool
}

func (n *Node) directConfigPath() string {
	if n.cfg.Dir == "" {
		return ""
	}
	return filepath.Join(n.cfg.Dir, directConfigFile)
}

func (n *Node) currentDirectConfig() *DirectConfig {
	path := n.directConfigPath()
	if path == "" {
		return nil
	}

	n.direct.mu.Lock()
	defer n.direct.mu.Unlock()
	if n.direct.closed {
		return n.direct.cfg
	}

	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if n.direct.present || !n.direct.loaded {
				n.direct.loaded = true
				n.direct.present = false
				n.direct.cfg = nil
				n.direct.modTime = time.Time{}
				n.direct.size = 0
				n.stopDirectServerLocked()
			}
			return nil
		}
		return n.direct.cfg
	}

	if n.direct.loaded && n.direct.present && info.ModTime().Equal(n.direct.modTime) && info.Size() == n.direct.size {
		return n.direct.cfg
	}

	cfg, _, err := readDirectConfigFile(path)
	if err != nil {
		log.Printf("scarlet-net: ignoring invalid %s: %v", path, err)
		n.direct.loaded = true
		n.direct.present = true
		n.direct.modTime = info.ModTime()
		n.direct.size = info.Size()
		return n.direct.cfg
	}

	n.direct.loaded = true
	n.direct.present = true
	n.direct.modTime = info.ModTime()
	n.direct.size = info.Size()
	n.direct.cfg = cfg
	n.syncDirectServerLocked(cfg)
	return cfg
}

func (n *Node) syncDirectServer() {
	_ = n.currentDirectConfig()
}

func (n *Node) syncDirectServerLocked(cfg *DirectConfig) {
	desired := ""
	if cfg != nil {
		desired = cfg.Listen
	}
	if desired == n.direct.listenAddr {
		return
	}
	n.stopDirectServerLocked()
	if desired == "" {
		return
	}
	if err := n.startDirectServerLocked(desired); err != nil {
		log.Printf("scarlet-net: direct listener on %s failed: %v", desired, err)
	}
}

func (n *Node) stopDirectServerLocked() {
	n.direct.listenAddr = ""
	if n.direct.httpSrv != nil {
		_ = n.direct.httpSrv.Close()
		n.direct.httpSrv = nil
	}
	if n.direct.ln != nil {
		_ = n.direct.ln.Close()
		n.direct.ln = nil
	}
	if n.direct.tunnelSrv != nil {
		_ = n.direct.tunnelSrv.Close()
		n.direct.tunnelSrv = nil
	}
	if n.direct.tunnelLn != nil {
		_ = n.direct.tunnelLn.Close()
		n.direct.tunnelLn = nil
	}
}

func (n *Node) closeDirect() {
	n.direct.mu.Lock()
	defer n.direct.mu.Unlock()
	n.direct.closed = true
	n.stopDirectServerLocked()
}

func (n *Node) startDirectServerLocked(listenAddr string) error {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	proxy := n.forwardProxy()
	tunnelLn := newChannelListener(ln.Addr())
	tunnelSrv := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       5 * time.Minute,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			if dc, ok := conn.(*directAuthedConn); ok {
				return context.WithValue(ctx, directNodeKey{}, dc.nodeID)
			}
			return ctx
		},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			nodeID, _ := r.Context().Value(directNodeKey{}).(string)
			if nodeID == "" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			stripDirectAndLinkHeaders(r.Header)
			r.Header.Set("X-Scarlet-Computer", nodeID)
			proxy.ServeHTTP(w, r)
		}),
	}
	httpSrv := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       5 * time.Minute,
		Handler:           n.directHandler(proxy, tunnelLn),
	}
	n.direct.listenAddr = listenAddr
	n.direct.ln = ln
	n.direct.httpSrv = httpSrv
	n.direct.tunnelLn = tunnelLn
	n.direct.tunnelSrv = tunnelSrv

	go tunnelSrv.Serve(tunnelLn)
	go httpSrv.Serve(ln)
	log.Printf("scarlet-net: direct listener active on %s", ln.Addr().String())
	return nil
}

func (n *Node) directListenAddr() string {
	n.direct.mu.Lock()
	defer n.direct.mu.Unlock()
	if n.direct.ln == nil {
		return ""
	}
	return n.direct.ln.Addr().String()
}

func stripDirectAndLinkHeaders(h http.Header) {
	h.Del("X-Scarlet-Net")
	h.Del("X-Scarlet-Computer")
	h.Del(directAuthHeader)
	h.Del(directNodeHeader)
}

func authorizeDirectRequest(cfg *DirectConfig, auth, nodeID string) bool {
	if cfg == nil || cfg.Secret == "" || nodeID == "" {
		return false
	}
	if subtle.ConstantTimeCompare([]byte(auth), []byte(cfg.Secret)) != 1 {
		return false
	}
	for _, p := range cfg.Peers {
		if p.Node != "" && p.Node == nodeID {
			return true
		}
	}
	return false
}

func (n *Node) directHandler(proxy *httputil.ReverseProxy, tunnelLn *channelListener) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cfg := n.currentDirectConfig()
		peerNode := strings.TrimSpace(r.Header.Get(directNodeHeader))
		if !authorizeDirectRequest(cfg, r.Header.Get(directAuthHeader), peerNode) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodConnect {
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "unsupported", http.StatusInternalServerError)
				return
			}
			local, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			enableKeepAlive(local)
			if _, err := rw.WriteString("HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
				local.Close()
				return
			}
			if err := rw.Flush(); err != nil {
				local.Close()
				return
			}
			var inner net.Conn = local
			if buffered := rw.Reader.Buffered(); buffered > 0 {
				peeked, err := rw.Reader.Peek(buffered)
				if err != nil {
					local.Close()
					return
				}
				head := slices.Clone(peeked)
				inner = &prefixConn{Conn: local, r: io.MultiReader(bytes.NewReader(head), local)}
			}
			authed := &directAuthedConn{Conn: inner, nodeID: peerNode}
			if !tunnelLn.enqueue(authed) {
				authed.Close()
			}
			return
		}
		stripDirectAndLinkHeaders(r.Header)
		r.Header.Set("X-Scarlet-Computer", peerNode)
		proxy.ServeHTTP(w, r)
	})
}

func directEndpointsForPeer(cfg *DirectConfig, host, expectedID string) []string {
	if cfg == nil || cfg.Secret == "" {
		return nil
	}
	var endpoints []string
	for _, p := range cfg.Peers {
		if len(p.Endpoints) == 0 {
			continue
		}
		matched := false
		if expectedID != "" && p.Node != "" {
			matched = p.Node == expectedID
		} else {
			matched = slices.Contains(p.IPs, host)
		}
		if !matched {
			continue
		}
		for _, ep := range p.Endpoints {
			if ep != "" && !slices.Contains(endpoints, ep) {
				endpoints = append(endpoints, ep)
			}
		}
	}
	return endpoints
}

func (n *Node) setSelfID(id string) {
	if id == "" {
		return
	}
	n.mu.Lock()
	n.selfID = id
	n.mu.Unlock()
}

func (n *Node) selfStableID(ctx context.Context) string {
	n.mu.RLock()
	id := n.selfID
	n.mu.RUnlock()
	if id != "" {
		return id
	}
	if n.lc == nil {
		return ""
	}
	st, err := n.lc.StatusWithoutPeers(ctx)
	if err != nil || st == nil || st.Self == nil {
		return ""
	}
	id = string(st.Self.ID)
	n.setSelfID(id)
	return id
}

func dialDirectEndpoint(ctx context.Context, endpoint, secret, selfNode string) (net.Conn, error) {
	dialer := net.Dialer{Timeout: directConnectTimeout}
	conn, err := dialer.DialContext(ctx, "tcp", endpoint)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(directHandshakeTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	_ = conn.SetDeadline(deadline)

	req, err := http.NewRequest(http.MethodConnect, "http://scarlet-direct:43872", nil)
	if err != nil {
		conn.Close()
		return nil, err
	}
	req.Host = "scarlet-direct:43872"
	req.Header.Set(directAuthHeader, secret)
	req.Header.Set(directNodeHeader, selfNode)

	if err := req.Write(conn); err != nil {
		conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	res, err := http.ReadResponse(br, req)
	if err != nil {
		conn.Close()
		return nil, err
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		conn.Close()
		return nil, errors.New("direct tunnel rejected: " + res.Status)
	}
	_ = conn.SetDeadline(time.Time{})
	enableKeepAlive(conn)
	if br.Buffered() > 0 {
		peeked, err := br.Peek(br.Buffered())
		if err != nil {
			conn.Close()
			return nil, err
		}
		head := slices.Clone(peeked)
		return &prefixConn{Conn: conn, r: io.MultiReader(bytes.NewReader(head), conn)}, nil
	}
	return conn, nil
}

func (n *Node) dialDirect(ctx context.Context, host, expectedID string) (net.Conn, bool) {
	cfg := n.currentDirectConfig()
	endpoints := directEndpointsForPeer(cfg, host, expectedID)
	if len(endpoints) == 0 {
		return nil, false
	}
	selfNode := cfg.SelfNode
	if selfNode == "" {
		selfNode = n.selfStableID(ctx)
	}
	if selfNode == "" {
		return nil, false
	}
	for _, ep := range endpoints {
		conn, err := dialDirectEndpoint(ctx, ep, cfg.Secret, selfNode)
		if err == nil {
			return conn, true
		}
	}
	return nil, false
}

func nonEmptyStrings(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

func (n *Node) standaloneStatus() Status {
	n.mu.RLock()
	signedIn := n.standaloneSignedIn
	n.mu.RUnlock()

	out := Status{
		TailnetEnabled: n.cfg.AllowTailnetPeers,
		State:          "NeedsLogin",
		Peers:          []Peer{},
	}
	if !signedIn {
		n.clearCaches()
		return out
	}

	cfg := n.currentDirectConfig()
	selfID := n.cfg.Hostname
	selfName := n.cfg.Hostname
	selfOS := runtime.GOOS
	selfIPs := []string{}
	if cfg != nil {
		if cfg.SelfNode != "" {
			selfID = cfg.SelfNode
		}
		if cfg.Self != nil {
			if cfg.Self.ID != "" {
				selfID = cfg.Self.ID
			}
			if cfg.Self.Name != "" {
				selfName = cfg.Self.Name
			}
			if cfg.Self.OS != "" {
				selfOS = cfg.Self.OS
			}
			if len(cfg.Self.IPs) > 0 {
				selfIPs = nonEmptyStrings(cfg.Self.IPs)
			}
		}
	}
	n.setSelfID(selfID)

	self := Peer{
		ID:       selfID,
		Approved: true,
		Name:     selfName,
		IPs:      selfIPs,
		Online:   true,
		OS:       selfOS,
	}

	peers := []Peer{}
	if cfg != nil {
		for _, p := range cfg.Peers {
			if p.Node == "" {
				continue
			}
			name := p.Name
			if name == "" {
				name = p.Node
			}
			peers = append(peers, Peer{
				ID:               p.Node,
				Approved:         true,
				RequiresApproval: false,
				Name:             name,
				IPs:              nonEmptyStrings(p.IPs),
				Online:           true,
				OS:               p.OS,
				Route:            "local",
			})
		}
	}
	n.cacheAllowedPeers(peers)

	out.State = "Running"
	out.Account = "localhost-adb"
	out.Self = &self
	out.Peers = peers
	return out
}
