package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

func TestShouldDisableNetnsFor(t *testing.T) {
	boolPtr := func(v bool) *bool { return &v }
	zeroCaps := []byte("Name:\tscarlet-net\nUid:\t0\t0\t0\t0\nCapEff:\t0000000000000000\n")
	netCaps := []byte("Name:\tscarlet-net\nUid:\t0\t0\t0\t0\nCapEff:\t0000000000003000\n")

	cases := []struct {
		name     string
		goos     string
		uid      int
		status   []byte
		routeErr error
		bindErr  error
		explicit *bool
		want     bool
	}{
		{
			name:     "android proot fake root with zero caps and EPERM",
			goos:     "linux",
			uid:      0,
			status:   zeroCaps,
			routeErr: os.ErrPermission,
			bindErr:  syscall.EPERM,
			want:     true,
		},
		{
			name:     "uid 0 without bind caps even if bindErr nil",
			goos:     "linux",
			uid:      0,
			status:   zeroCaps,
			routeErr: nil,
			bindErr:  nil,
			want:     true,
		},
		{
			name:     "real root with CAP_NET_ADMIN and CAP_NET_RAW",
			goos:     "linux",
			uid:      0,
			status:   netCaps,
			routeErr: nil,
			bindErr:  nil,
			want:     false,
		},
		{
			name:     "uid 0 with caps but SO_BINDTODEVICE EPERM",
			goos:     "linux",
			uid:      0,
			status:   netCaps,
			routeErr: nil,
			bindErr:  syscall.EPERM,
			want:     true,
		},
		{
			name:     "normal non-root linux desktop user",
			goos:     "linux",
			uid:      1000,
			status:   zeroCaps,
			routeErr: nil,
			bindErr:  syscall.EPERM,
			want:     false,
		},
		{
			name:     "non-root with unreadable route and EPERM",
			goos:     "linux",
			uid:      10318,
			status:   zeroCaps,
			routeErr: os.ErrPermission,
			bindErr:  syscall.EPERM,
			want:     true,
		},
		{
			name:     "explicit true override on darwin",
			goos:     "darwin",
			uid:      501,
			explicit: boolPtr(true),
			want:     true,
		},
		{
			name:     "explicit false override on proot",
			goos:     "linux",
			uid:      0,
			status:   zeroCaps,
			routeErr: os.ErrPermission,
			bindErr:  syscall.EPERM,
			explicit: boolPtr(false),
			want:     false,
		},
		{
			name: "darwin default unchanged",
			goos: "darwin",
			uid:  0,
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := shouldDisableNetnsFor(tc.goos, tc.uid, tc.status, tc.routeErr, tc.bindErr, tc.explicit)
			if got != tc.want {
				t.Fatalf("shouldDisableNetnsFor() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDirectConfigParsing(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, directConfigFile)
	raw := `{
		"listen": "127.0.0.1:43873",
		"secret": "0123456789abcdef0123456789abcdef",
		"peers": {
			"PEER1": {
				"ips": ["100.64.0.2"],
				"endpoints": ["127.0.0.1:43873"]
			}
		}
	}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _, err := readDirectConfigFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Peers) != 1 || cfg.Peers[0].Node != "PEER1" || cfg.Peers[0].Endpoints[0] != "127.0.0.1:43873" {
		t.Fatalf("unexpected parsed peers: %+v", cfg.Peers)
	}
}

func directTestStatus(selfID, peerID, peerIP string) *ipnstate.Status {
	peerKey := key.NewNode().Public()
	return &ipnstate.Status{
		BackendState:   "Running",
		CurrentTailnet: &ipnstate.TailnetStatus{MagicDNSSuffix: "tail-scale.ts.net"},
		Self: &ipnstate.PeerStatus{
			ID:           tailcfg.StableNodeID(selfID),
			HostName:     "scarlet-self",
			DNSName:      "scarlet-self.tail-scale.ts.net.",
			UserID:       10,
			TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.1")},
		},
		Peer: map[key.NodePublic]*ipnstate.PeerStatus{
			peerKey: {
				ID:           tailcfg.StableNodeID(peerID),
				HostName:     "scarlet-peer",
				DNSName:      "scarlet-peer.tail-scale.ts.net.",
				UserID:       10,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr(peerIP)},
				Online:       true,
			},
		},
	}
}

func TestDirectDialPreferAndFailover(t *testing.T) {
	// Mock remote Scarlet engine supporting normal HTTP, chunked streaming, and WebSocket upgrade.
	var received []string
	engineSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
			rw.Flush()
			buf := make([]byte, 16)
			n, err := rw.Read(buf)
			if err == nil && n > 0 {
				_, _ = conn.Write([]byte("ws:" + r.Header.Get("X-Scarlet-Computer") + ":" + string(buf[:n])))
			}
			return
		}
		body, _ := io.ReadAll(r.Body)
		received = append(received, r.Header.Get("X-Scarlet-Net")+"|"+r.Header.Get("X-Scarlet-Computer")+"|"+r.URL.Path+"|"+string(body))
		if r.URL.Path == "/stream" {
			flusher, _ := w.(http.Flusher)
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "chunk1-")
			if flusher != nil {
				flusher.Flush()
			}
			_, _ = io.WriteString(w, "chunk2")
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer engineSrv.Close()

	secret := "0123456789abcdef0123456789abcdef"
	remoteDir := t.TempDir()
	remoteCfg := DirectConfig{
		Listen: "127.0.0.1:0",
		Secret: secret,
		Peers:  directPeerList{{Node: "SELF1", IPs: []string{"100.64.0.1"}}},
	}
	rawRemote, _ := json.Marshal(remoteCfg)
	if err := os.WriteFile(filepath.Join(remoteDir, directConfigFile), rawRemote, 0o600); err != nil {
		t.Fatal(err)
	}

	remoteNode := &Node{
		cfg: Config{
			Dir:      remoteDir,
			Hostname: "scarlet-remote",
			Token:    strings.Repeat("r", 32),
			Forward:  strings.TrimPrefix(engineSrv.URL, "http://"),
		},
		allowedIPs:  map[string]struct{}{},
		connections: make(map[*peerConn]string),
		whoCache:    map[string]whoEntry{},
	}
	remoteNode.syncDirectServer()
	t.Cleanup(func() { remoteNode.closeDirect() })
	listenAddr := remoteNode.directListenAddr()
	if listenAddr == "" {
		t.Fatal("expected remote direct listener to start")
	}

	localDir := t.TempDir()
	localCfg := DirectConfig{
		Secret: secret,
		Peers:  directPeerList{{Node: "PEER1", IPs: []string{"100.64.0.2"}, Endpoints: []string{listenAddr}}},
	}
	rawLocal, _ := json.Marshal(localCfg)
	if err := os.WriteFile(filepath.Join(localDir, directConfigFile), rawLocal, 0o600); err != nil {
		t.Fatal(err)
	}

	st := directTestStatus("SELF1", "PEER1", "100.64.0.2")
	var tsnetCalled atomic.Int32
	localNode := &Node{
		cfg: Config{
			Dir:      localDir,
			Hostname: "scarlet-local",
			Token:    strings.Repeat("l", 32),
		},
		lc: &fakeLocalClient{status: st},
		dialTSNet: func(ctx context.Context, network, addr string) (net.Conn, error) {
			tsnetCalled.Add(1)
			c1, c2 := net.Pipe()
			go func() {
				_, _ = io.Copy(io.Discard, c2)
				c2.Close()
			}()
			return c1, nil
		},
		allowedIPs:  map[string]struct{}{},
		connections: make(map[*peerConn]string),
		whoCache:    map[string]whoEntry{},
	}
	t.Cleanup(func() { localNode.closeDirect() })

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Direct endpoint is preferred over tsnet.
	conn, err := localNode.dialPeer(ctx, "100.64.0.2:43872", "PEER1")
	if err != nil {
		t.Fatalf("dialPeer failed: %v", err)
	}
	if tsnetCalled.Load() != 0 {
		t.Fatalf("expected direct dial to skip tsnet, got tsnetCalled=%d", tsnetCalled.Load())
	}

	// Keep-alive request 1 with forged headers stripped.
	status, body := call(t, conn, map[string]string{"X-Scarlet-Computer": "forged", "X-Scarlet-Net": "wrong"})
	if status != 200 || body != "ok" {
		t.Fatalf("call 1 = (%d, %q), want (200, ok)", status, body)
	}
	// Keep-alive chunked stream request 2 on the same socket.
	req2, _ := http.NewRequest("GET", "http://scarlet/stream", nil)
	if err := req2.Write(conn); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	res2, err := http.ReadResponse(br, req2)
	if err != nil {
		t.Fatal(err)
	}
	streamBody, _ := io.ReadAll(res2.Body)
	res2.Body.Close()
	if res2.StatusCode != 200 || string(streamBody) != "chunk1-chunk2" {
		t.Fatalf("stream = (%d, %q), want (200, chunk1-chunk2)", res2.StatusCode, string(streamBody))
	}
	conn.Close()

	if len(received) != 2 {
		t.Fatalf("received %d requests, want 2: %+v", len(received), received)
	}
	wantPrefix := remoteNode.cfg.Token + "|SELF1|"
	for _, entry := range received {
		if !strings.HasPrefix(entry, wantPrefix) {
			t.Fatalf("forwarded headers = %q, want prefix %q", entry, wantPrefix)
		}
	}

	// 2. WebSocket upgrade over direct tunnel.
	wsConn, err := localNode.dialPeer(ctx, "100.64.0.2:43872", "PEER1")
	if err != nil {
		t.Fatalf("dialPeer for ws failed: %v", err)
	}
	wsReq, _ := http.NewRequest("GET", "http://scarlet/ws", nil)
	wsReq.Header.Set("Connection", "Upgrade")
	wsReq.Header.Set("Upgrade", "websocket")
	if err := wsReq.Write(wsConn); err != nil {
		t.Fatal(err)
	}
	wsBr := bufio.NewReader(wsConn)
	wsRes, err := http.ReadResponse(wsBr, wsReq)
	if err != nil {
		t.Fatal(err)
	}
	if wsRes.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("ws status = %d, want 101", wsRes.StatusCode)
	}
	if _, err := wsConn.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	replyBuf := make([]byte, 32)
	_ = wsConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	nRead, err := wsBr.Read(replyBuf)
	if err != nil {
		t.Fatal(err)
	}
	if string(replyBuf[:nRead]) != "ws:SELF1:hello" {
		t.Fatalf("ws reply = %q, want ws:SELF1:hello", string(replyBuf[:nRead]))
	}
	wsConn.Close()

	// 3. When direct endpoint refuses connection, dialPeer seamlessly fails over to tsnet.
	remoteNode.closeDirect()
	fallbackConn, err := localNode.dialPeer(ctx, "100.64.0.2:43872", "PEER1")
	if err != nil {
		t.Fatalf("dialPeer failover failed: %v", err)
	}
	fallbackConn.Close()
	if tsnetCalled.Load() != 1 {
		t.Fatalf("expected tsnet fallback once, got %d", tsnetCalled.Load())
	}

	// 4. Live reload of direct.json updates endpoints without restart.
	closedLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := closedLn.Addr().String()
	closedLn.Close()

	localCfg.Peers[0].Endpoints = []string{deadAddr}
	rawUpdated, _ := json.Marshal(localCfg)
	if err := os.WriteFile(filepath.Join(localDir, directConfigFile), rawUpdated, 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(filepath.Join(localDir, directConfigFile), future, future)

	eps := directEndpointsForPeer(localNode.currentDirectConfig(), "100.64.0.2", "PEER1")
	if len(eps) != 1 || eps[0] != deadAddr {
		t.Fatalf("live reload endpoints = %v, want [%s]", eps, deadAddr)
	}
}

func TestDirectAuthRejection(t *testing.T) {
	var reached atomic.Int32
	engineSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Add(1)
		_, _ = io.WriteString(w, "ok")
	}))
	defer engineSrv.Close()

	secret := "super-secret-token-value"
	dir := t.TempDir()
	cfg := DirectConfig{
		Listen: "127.0.0.1:0",
		Secret: secret,
		Peers:  directPeerList{{Node: "PEER1"}},
	}
	raw, _ := json.Marshal(cfg)
	if err := os.WriteFile(filepath.Join(dir, directConfigFile), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	n := &Node{
		cfg: Config{
			Dir:     dir,
			Token:   strings.Repeat("t", 32),
			Forward: strings.TrimPrefix(engineSrv.URL, "http://"),
		},
		allowedIPs:  map[string]struct{}{},
		connections: make(map[*peerConn]string),
		whoCache:    map[string]whoEntry{},
	}
	n.syncDirectServer()
	t.Cleanup(func() { n.closeDirect() })
	addr := n.directListenAddr()
	if addr == "" {
		t.Fatal("direct listener not started")
	}

	cases := []struct {
		name   string
		method string
		auth   string
		node   string
	}{
		{name: "missing auth", method: http.MethodConnect, auth: "", node: "PEER1"},
		{name: "wrong auth", method: http.MethodConnect, auth: "wrong-secret-token-value", node: "PEER1"},
		{name: "unknown node", method: http.MethodConnect, auth: secret, node: "UNKNOWN"},
		{name: "empty node", method: http.MethodConnect, auth: secret, node: ""},
		{name: "direct HTTP wrong auth", method: http.MethodGet, auth: "nope", node: "PEER1"},
		{name: "direct HTTP unknown node", method: http.MethodGet, auth: secret, node: "OTHER"},
	}

	client := &http.Client{Timeout: 2 * time.Second}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(tc.method, "http://"+addr+"/hello", nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.method == http.MethodConnect {
				req.Host = "scarlet-direct:43872"
			}
			if tc.auth != "" {
				req.Header.Set(directAuthHeader, tc.auth)
			}
			if tc.node != "" {
				req.Header.Set(directNodeHeader, tc.node)
			}
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
			if res.StatusCode != http.StatusForbidden {
				t.Fatalf("status = %d, want 403", res.StatusCode)
			}
		})
	}

	if reached.Load() != 0 {
		t.Fatalf("engine was reached %d times by unauthorized requests", reached.Load())
	}

	// Empty secret in config must also reject everything.
	if authorizeDirectRequest(&DirectConfig{Secret: "", Peers: directPeerList{{Node: "PEER1"}}}, "", "PEER1") {
		t.Fatal("authorizeDirectRequest accepted empty secret")
	}
}

func TestStandaloneModeBidirectionalAndLifecycle(t *testing.T) {
	// Fake SCARLET_NET_FORWARD servers for both nodes recording X-Scarlet-Net, X-Scarlet-Computer, and path/body.
	gotA := make(chan string, 8)
	forwardA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		gotA <- r.Header.Get("X-Scarlet-Net") + "|" + r.Header.Get("X-Scarlet-Computer") + "|" + r.URL.Path + "|" + string(body)
		_, _ = io.WriteString(w, "from-A")
	}))
	defer forwardA.Close()

	gotB := make(chan string, 8)
	forwardB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		gotB <- r.Header.Get("X-Scarlet-Net") + "|" + r.Header.Get("X-Scarlet-Computer") + "|" + r.URL.Path + "|" + string(body)
		_, _ = io.WriteString(w, "from-B")
	}))
	defer forwardB.Close()

	secret := strings.Repeat("ab", 32)
	dirA := t.TempDir()
	dirB := t.TempDir()

	// Pick two free ephemeral loopback ports to simulate ADB forward/reverse tunnels.
	reservePort := func() string {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := ln.Addr().String()
		ln.Close()
		return addr
	}
	listenA := reservePort()
	listenB := reservePort()

	writeDirect := func(dir string, cfg DirectConfig) {
		raw, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, directConfigFile), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	writeDirect(dirA, DirectConfig{
		Standalone: true,
		Self: &DirectSelf{
			ID:   "NODE-A",
			Name: "scarlet-laptop",
			IPs:  []string{"100.64.0.1"},
		},
		Listen: listenA,
		Secret: secret,
		Peers: directPeerList{{
			Node:      "NODE-B",
			Name:      "scarlet-flip3",
			IPs:       []string{"100.64.0.2"},
			OS:        "linux",
			Endpoints: []string{listenB},
		}},
	})
	writeDirect(dirB, DirectConfig{
		Standalone: true,
		Self: &DirectSelf{
			ID:   "NODE-B",
			Name: "scarlet-flip3",
			IPs:  []string{"100.64.0.2"},
		},
		Listen: listenB,
		Secret: secret,
		Peers: directPeerList{{
			Node:      "NODE-A",
			Name:      "scarlet-laptop",
			IPs:       []string{"100.64.0.1"},
			OS:        "linux",
			Endpoints: []string{listenA},
		}},
	})

	tokenA := strings.Repeat("a", 32)
	tokenB := strings.Repeat("b", 32)
	nodeA, err := Start(Config{
		Dir:               dirA,
		Hostname:          "scarlet-laptop",
		Token:             tokenA,
		Forward:           strings.TrimPrefix(forwardA.URL, "http://"),
		AllowTailnetPeers: true,
	})
	if err != nil {
		t.Fatalf("Start(nodeA) failed: %v", err)
	}
	defer func() {
		if err := nodeA.Close(); err != nil {
			t.Fatalf("nodeA.Close() failed: %v", err)
		}
	}()

	nodeB, err := Start(Config{
		Dir:      dirB,
		Hostname: "scarlet-flip3",
		Token:    tokenB,
		Forward:  strings.TrimPrefix(forwardB.URL, "http://"),
	})
	if err != nil {
		t.Fatalf("Start(nodeB) failed: %v", err)
	}
	defer func() {
		if err := nodeB.Close(); err != nil {
			t.Fatalf("nodeB.Close() failed: %v", err)
		}
	}()

	if nodeA.srv != nil || nodeA.lc != nil || nodeA.ln != nil {
		t.Fatal("standalone nodeA should not initialize tsnet server")
	}
	if nodeB.srv != nil || nodeB.lc != nil || nodeB.ln != nil {
		t.Fatal("standalone nodeB should not initialize tsnet server")
	}

	apiA := httptest.NewServer(nodeA.Handler())
	defer apiA.Close()
	apiB := httptest.NewServer(nodeB.Handler())
	defer apiB.Close()

	callAPI := func(baseURL, token, method, path string) (int, Status) {
		req, err := http.NewRequest(method, baseURL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		res, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var st Status
		if err := json.NewDecoder(res.Body).Decode(&st); err != nil {
			t.Fatal(err)
		}
		return res.StatusCode, st
	}

	// 1. Initial GET /status returns Running with Self, Peers, and localhost-adb account.
	codeA, stA := callAPI(apiA.URL, tokenA, http.MethodGet, "/status")
	if codeA != http.StatusOK || stA.State != "Running" || !stA.TailnetEnabled || stA.Account != "localhost-adb" {
		t.Fatalf("nodeA status = (%d, %+v)", codeA, stA)
	}
	if stA.Self == nil || stA.Self.ID != "NODE-A" || stA.Self.Name != "scarlet-laptop" || !stA.Self.Online || len(stA.Self.IPs) != 1 || stA.Self.IPs[0] != "100.64.0.1" {
		t.Fatalf("nodeA self = %+v", stA.Self)
	}
	if len(stA.Peers) != 1 || stA.Peers[0].ID != "NODE-B" || stA.Peers[0].Name != "scarlet-flip3" || !stA.Peers[0].Online || !stA.Peers[0].Approved || stA.Peers[0].RequiresApproval || stA.Peers[0].Route != "local" {
		t.Fatalf("nodeA peers = %+v", stA.Peers)
	}

	codeB, stB := callAPI(apiB.URL, tokenB, http.MethodGet, "/status")
	if codeB != http.StatusOK || stB.State != "Running" || stB.TailnetEnabled || stB.Account != "localhost-adb" {
		t.Fatalf("nodeB status = (%d, %+v)", codeB, stB)
	}
	if len(stB.Peers) != 1 || stB.Peers[0].ID != "NODE-A" || stB.Peers[0].Name != "scarlet-laptop" || !stB.Peers[0].Online || stB.Peers[0].Route != "local" {
		t.Fatalf("nodeB peers = %+v", stB.Peers)
	}

	// 2. Bidirectional HTTP CONNECT via loopback API -> direct listener -> forward server.
	dialConnect := func(apiURL, token, target, peerNode string) net.Conn {
		addr := strings.TrimPrefix(apiURL, "http://")
		conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(http.MethodConnect, "http://"+target, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = target
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Scarlet-Node", peerNode)
		if err := req.Write(conn); err != nil {
			t.Fatal(err)
		}
		br := bufio.NewReader(conn)
		res, err := http.ReadResponse(br, req)
		if err != nil {
			conn.Close()
			t.Fatalf("CONNECT %s failed: %v", target, err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusOK {
			conn.Close()
			t.Fatalf("CONNECT %s status = %d, want 200", target, res.StatusCode)
		}
		return conn
	}

	// A -> B
	connAB := dialConnect(apiA.URL, tokenA, "100.64.0.2:43872", "NODE-B")
	statusAB, bodyAB := call(t, connAB, map[string]string{"X-Scarlet-Computer": "forged", "X-Scarlet-Net": "wrong"})
	connAB.Close()
	if statusAB != http.StatusOK || bodyAB != "from-B" {
		t.Fatalf("A->B call = (%d, %q), want (200, from-B)", statusAB, bodyAB)
	}
	if got := <-gotB; got != tokenB+"|NODE-A|/hello|ping" {
		t.Fatalf("forwardB got %q, want %q", got, tokenB+"|NODE-A|/hello|ping")
	}

	// B -> A
	connBA := dialConnect(apiB.URL, tokenB, "100.64.0.1:43872", "NODE-A")
	statusBA, bodyBA := call(t, connBA, map[string]string{"X-Scarlet-Computer": "forged", "X-Scarlet-Net": "wrong"})
	connBA.Close()
	if statusBA != http.StatusOK || bodyBA != "from-A" {
		t.Fatalf("B->A call = (%d, %q), want (200, from-A)", statusBA, bodyBA)
	}
	if got := <-gotA; got != tokenA+"|NODE-B|/hello|ping" {
		t.Fatalf("forwardA got %q, want %q", got, tokenA+"|NODE-B|/hello|ping")
	}

	// 3. Logout flips state to NeedsLogin and rejects CONNECT; Login restores Running.
	codeOut, stOut := callAPI(apiA.URL, tokenA, http.MethodPost, "/logout")
	if codeOut != http.StatusOK || stOut.State != "NeedsLogin" || len(stOut.Peers) != 0 || stOut.Self != nil {
		t.Fatalf("logout status = (%d, %+v)", codeOut, stOut)
	}
	if _, err := nodeA.Dial(context.Background(), "100.64.0.2:43872"); err == nil {
		t.Fatal("expected Dial to fail while logged out")
	}

	codeIn, stIn := callAPI(apiA.URL, tokenA, http.MethodPost, "/login")
	if codeIn != http.StatusOK || stIn.State != "Running" || len(stIn.Peers) != 1 || stIn.Self == nil || stIn.Self.ID != "NODE-A" {
		t.Fatalf("login status = (%d, %+v)", codeIn, stIn)
	}
}
