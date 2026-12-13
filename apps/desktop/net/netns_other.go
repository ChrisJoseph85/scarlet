//go:build !linux

package main

func probeBindToDevice() error {
	return nil
}
