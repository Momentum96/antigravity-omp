from profile import *
source_root = Path(sys.argv[2]).resolve()
source = source_root / 'src/crypto/tls/handshake_client.go'
output_dir = Path(sys.argv[3]).resolve()
p = derive(Binary(sys.argv[1]))
e = p['ech']
text = source.read_text()


def replace(old, new):
    global text
    check(text.count(old) == 1, 'public Go anchor ' + old)
    text = text.replace(old, new)


def lit(key, kind='uint16'):
    return '[]' + kind + '{' + ','.join(map(hex, p[key])) + '}'


replace('"crypto/ecdsa"', '"crypto/ecdh"\n\t"crypto/ecdsa"')
replace(
    'hello.supportedSignatureAlgorithmsCert = supportedSignatureAlgorithmsCert(minVersion, maxVersion)',
    '',
)
anchor = 'keyShareKeys, hello.keyShares, err = config.clientKeyShares(hello.supportedCurves)'
replace(
    anchor,
    '''if !fips140tls.Required() && len(config.CipherSuites) == 0 && len(config.CurvePreferences) == 0 && slices.Equal(hello.supportedVersions, %s) {
        hello.cipherSuites = %s
        hello.supportedCurves = %s
        hello.supportedSignatureAlgorithms = %s
    }
    '''
    % (lit('versions'), lit('ciphers'), lit('groups', 'CurveID'), lit('signatures', 'SignatureScheme'))
    + anchor,
)
anchor = 'return hello, keyShareKeys, ech, nil'
replace(
    anchor,
    '''if ech == nil && !fips140tls.Required() {
        var r [2]byte
        if _, err := io.ReadFull(config.rand(), r[:]); err != nil {
            return nil, nil, nil, err
        }
        suites := []uint16{%s}
        priv, err := ecdh.X25519().GenerateKey(config.rand())
        if err != nil {
            return nil, nil, nil, err
        }
        inner := *hello
        inner.encryptedClientHello = []byte{1}
        encoded, err := encodeInnerClientHello(&inner, %d)
        if err != nil {
            return nil, nil, nil, err
        }
        payload := make([]byte, len(encoded)+%d)
        if _, err := io.ReadFull(config.rand(), payload); err != nil {
            return nil, nil, nil, err
        }
        hello.encryptedClientHello, err = generateOuterECHExt(r[1], %d, suites[int(r[0])%%len(suites)], priv.PublicKey().Bytes(), payload)
        if err != nil {
            return nil, nil, nil, err
        }
    }
    '''
    % (','.join(map(hex, e['aeads'])), e['maxName'], e['tag'], e['kdf'])
    + anchor,
)

output_dir.mkdir(parents=True, exist_ok=True)
output = output_dir / 'handshake_client.go'
output.write_text(text)
alpn_target = Path(__file__).resolve().parent.parent / 'native-http' / 'profile_alpn.go'
alpn_file = output_dir / 'profile_alpn.go'
def go_strings(values):
    return '[]string{' + ','.join(json.dumps(value) for value in values) + '}'
alpn_file.write_text(
    'package main\n\n'
    '// Generated from the selected agy binary by native-tls-profile/generate.py.\n'
    'var nativeHTTP1ALPN = ' + go_strings(p['alpn']['http1']) + '\n'
    'var nativeHTTP2ALPN = ' + go_strings(p['alpn']['http2']) + '\n'
)
(output_dir / 'overlay.json').write_text(json.dumps({'Replace': {str(source): str(output), str(alpn_target): str(alpn_file)}}))
(output_dir / 'profile.json').write_text(json.dumps(p, sort_keys=True, separators=(',', ':')))
