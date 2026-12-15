from inspect_tls import *
from pathlib import Path

def digest_arm64(b,n):
    sig=hashlib.sha256();calls=dict(b.calls(n));refs={pc+4 for pc,a,k in b.refs(n)}
    for pc,w in b.ops(n):
        if pc in calls:
            sig.update(('BL:'+calls[pc]+'\0').encode()); continue
        if w&0x9f000000==0x90000000: w&=0x9f00001f
        elif pc in refs:w&=~(4095<<10)
        elif n in ('curvePreferenceOrder','enabledSignatureAlgorithms') and w&0x7f800000 in (0x52800000,0x72800000): w&=~(65535<<5)
        sig.update(struct.pack('<I',w))
    return sig.hexdigest()

def digest_amd64(b,n):
    data,pc=b.raw(n); ba=bytearray(data); ops=Amd64Ops(b)
    for p,name in ops.calls(n):
        off=p-pc
        if 0<=off<=len(ba)-5 and ba[off]==0xe8:
            ba[off+1:off+5]=hashlib.sha256(name.encode()).digest()[:4]
    for i in range(len(data)-3):
        j=i
        if 0x40<=data[j]<=0x4f: j+=1
        if j<len(data) and data[j]==0x66: j+=1
        if j+6>len(data): continue
        op=data[j]
        if op not in (0x8b,0x8d,0x89,0x8a,0x88,0x03,0x2b,0x3b,0x85): continue
        if data[j+1]&0xc7!=0x05: continue
        ba[j+2:j+6]=b'\0\0\0\0'
    if n in ('curvePreferenceOrder','enabledSignatureAlgorithms'):
        for p,_,_ in ops.movabs(n):
            off=p-pc
            if 0<=off<=len(ba)-10: ba[off+2:off+10]=b'\0'*8
        for p,v,sz,disp,sib,modrm,mem in ops.imm_stores(n):
            off=p-pc; j=off
            if data[j]==0x66:j+=1
            if 0x40<=data[j]<=0x4f:j+=1
            k,*_=parse_modrm(data,j+1)
            ba[k:k+sz]=b'\0'*sz
    return hashlib.sha256(bytes(ba)).hexdigest()

def guard(b):
    schema=Path(__file__).with_name(f'shapes-{b.arch}.json')
    schemas=json.loads(schema.read_text())
    check(isinstance(schemas,dict) and schemas,'missing shape schemas for '+str(b.arch))
    first=next(iter(schemas.values()))
    names=set(first)
    check(names,'empty shape schema')
    for variant,m in schemas.items():
        check(set(m)==names,'shape schema '+variant+' has inconsistent function set')
    digest=digest_arm64 if b.arch=='arm64' else digest_amd64 if b.arch=='amd64' else None
    check(digest,'no shape digest for '+str(b.arch))
    actual={n:digest(b,n) for n in names}
    for variant,expected in schemas.items():
        if all(expected[n]==actual[n] for n in names): return
    variant,expected=max(schemas.items(),key=lambda kv:sum(kv[1][n]==actual[n] for n in names))
    for n in sorted(names):
        if expected[n]!=actual[n]:
            check(False,'changed crypto/tls.'+n+' '+b.arch+' logic '+actual[n][:12]+' expected '+expected[n][:12]+' ('+variant+')')
