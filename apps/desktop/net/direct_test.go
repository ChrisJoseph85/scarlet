package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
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
			ID:           "n" + selfID, // placeholder overwritten below
			HostName:     "scarlet-self",
			DNSName:      "scarlet-self.tail-scale.ts.net.",
			UserID:       10,
			TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.1")},
		},
		Peer: map[key.NodePublic]*ipnstate.PeerStatus{
			peerKey: {
				ID:           "n" + peerID,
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
	st.Self.ID = "SELF1"
	for _, p := range st.Peer {
		p.ID = "PEER1"
	}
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
