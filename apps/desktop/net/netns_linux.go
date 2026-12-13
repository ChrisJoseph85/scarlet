//go:build linux

package main

import "syscall"

// probeBindToDevice checks whether SO_BINDTODEVICE is permitted in the current
// Linux environment. In Android proot, fake uid=0 lacks CAP_NET_RAW and fails
// with EPERM, which causes Tailscale's netns dialer/listener to fail hard.
func probeBindToDevice() error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	return syscall.SetsockoptString(fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, "lo")
}
