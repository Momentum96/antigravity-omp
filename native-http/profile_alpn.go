package main

// Fallbacks for direct Go builds and tests. The extension build replaces this
// file through -overlay with values extracted from the selected agy binary.
var nativeHTTP1ALPN = []string{"http/1.1"}
var nativeHTTP2ALPN = []string{"h2", "http/1.1"}
