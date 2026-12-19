from inspect_tls import Binary,Amd64Ops,check,get,json,sys,struct,x86_insns,x86_prefix
from pathlib import Path
root=Path(__file__).resolve().parent
make='(*Conn).makeClientHello'; grease='newGreaseECHExtension'; marshal='(*clientHelloMsg).marshalMsg'
CIPHERS={0xc02b,0xc02f,0xc02c,0xc030,0xcca9,0xcca8,0xc009,0xc013,0xc00a,0xc014,0x1301,0x1302,0x1303}
GROUPS={4588,4587,4589,24,25,29,23}
SIGNATURES={0x904,0x905,0x906,0x804,0x403,0x807,0x805,0x806,0x401,0x501,0x601,0x503,0x603}
EXTENSIONS_RAW=[11,35,65281,23,18,42,57,65037,5,10,13,50,16,43,44,51,45,64768,41]
EXTENSIONS_IGNORED=(35,42,57,50,44,45,64768,41)

def imm(w):
    op=w&0x7f800000
    if op in (0x52800000,0x12800000):
        v=(w>>5)&65535
        return v if op==0x52800000 else (~v)&65535
    if w&0x7f8003e0==0x320003e0:
        s=(w>>10)&63; r=(w>>16)&63
        bits=(64*((w>>22)&1)+(63-s)).bit_length()-1
        size=1<<bits; mask=(1<<size)-1; r%=size
        v=(1<<((s%size)+1))-1
        return ((v>>r)|(v<<(size-r)))&mask&65535

def slices(b,name):
    for _,a,_ in b.refs(name):
        try:
            ptr,n,cap=get('<3Q',b.data(a,24))
            if 0<n==cap and n<=64:yield list(get('<%dH'%n,b.data(ptr,2*n)))
        except ValueError:continue

def stores(b,n,mask,pattern):
    prev=0
    for pc,w in b.ops(n):
        if w&mask==pattern and prev&31==w&31:
            v=imm(prev)
            if v!=None:yield v
        prev=w

def take_slices(values,count,reason):
    values=list(values)
    check(len(values)>=count,reason)
    return values[:count]

def validate_ciphers(aes,other,t13,other13,disabled):
    check(len(disabled)==12 and set(disabled)<=set(aes) and set(aes)==set(other) and set(t13)==set(other13),'cipher slices or disabled map')
    return [x for x in aes if x not in disabled]+t13

def validate_versions(versions,floors):
    check(len(floors)==4,'minimum TLS version gates')
    return [v for v in versions if v>=floors[1]]

def validate_groups(g,enabled,mask):
    check(len(g)==12 and len(enabled)==3 and mask is not None and len(mask)==7 and set(mask)<={0,1},'group gates')
    return [x for x in g[8:]+g[:4] if x in enabled or 23<=x<=29 and mask[x-23]]

def validate_shares(groups,shares):
    check(shares is not None and len(shares)==2 and groups and shares[0]==groups[0] and shares[1] in groups,'key share conditional')
    lengths={4588:1216,24:97}
    check(set(shares)<=lengths.keys(),'unknown key exchange')
    return [[x,lengths[x]] for x in shares]

def validate_signatures(sigs):
    check(len(sigs)==15,'signature constructor')
    sigs=[x for x in sigs if x>>8!=2]
    check(set(sigs)==SIGNATURES,'public signature support')
    return sigs

def validate_public(ciphers,groups,versions):
    check(set(ciphers)==CIPHERS,'public cipher support')
    check(set(groups)==GROUPS and versions==[772,771],'public group/version support')

def validate_extensions(exts):
    check(exts==EXTENSIONS_RAW,f'marshal ext stores {exts}')
    return [x for x in exts if x not in EXTENSIONS_IGNORED]

def alpn_token(raw):
    raw=raw.rstrip(b'\0')
    if not 2<=len(raw)<=16: return None
    if any(not (48<=c<=57 or 65<=c<=90 or 97<=c<=122 or c in b'./_-') for c in raw): return None
    return raw.decode('ascii')

def final_tokens(found):
    unique=[]
    for value in found:
        if value not in unique: unique.append(value)
    return [value for value in unique if not any(len(other)>len(value) and other.startswith(value) for other in unique)]

def arm64_alpn_tokens(data):
    regs={}; found=[]
    for (w,) in struct.iter_unpack('<I',data):
        op=w&0xff800000; rd=w&31
        if op not in (0xd2800000,0xf2800000): continue
        imm=(w>>5)&0xffff; shift=((w>>21)&3)*16
        value=(imm<<shift) if op==0xd2800000 else ((regs.get(rd,0)&~(0xffff<<shift))|(imm<<shift))
        regs[rd]=value&0xffffffffffffffff
        token=alpn_token(regs[rd].to_bytes(8,'little'))
        if token: found.append(token)
    return final_tokens(found)

def amd64_alpn_tokens(data):
    found=[]
    for _,ins in x86_insns(data):
        j,rex,p66=x86_prefix(ins)
        if j>=len(ins): continue
        op=ins[j]
        if p66 and rex==0 and op==0x81 and len(ins)==j+4 and ins[j+1]==0x38:
            token=alpn_token(struct.pack('<H',get('<H',ins,j+2)[0]))
            if token: found.append(token)
        elif rex==0x48 and 0xb8<=op<=0xbf and len(ins)==j+9:
            token=alpn_token(struct.pack('<Q',get('<Q',ins,j+1)[0]))
            if token: found.append(token)
    return final_tokens(found)

def extract_alpn(b):
    keys=[name for name in b.extra_fns if name.endswith('net/http.adjustNextProtos.func1')]
    check(len(keys)==1,'native ALPN predicate missing')
    start,end=b.extra_fns[keys[0]]
    p=b.file(start,end-start)
    data=b.b[p:p+end-start]
    found=set(arm64_alpn_tokens(data) if b.arch=='arm64' else amd64_alpn_tokens(data))
    check(found=={'h2','http/1.1'},f'native HTTP ALPN set {sorted(found)}')
    check(any(name.endswith('.stripHTTP2NextProto') for name in b.extra_fns),'native Cloud Code ALPN stripping')
    # Go net/http.adjustNextProtos appends h2 then http/1.1 when missing; predicate order is not wire order.
    http2=['h2','http/1.1']
    return dict(http1=[value for value in http2 if value!='h2'],http2=http2)

def build_profile(ciphers,groups,shares,signatures,versions,extensions,ids,methods,name,tag,alpn):
    check('crypto/ecdh.(*x25519Curve).GenerateKey' in methods and ids==[1,1,2,3],'HPKE suite or KEM')
    body=34+1+2+2*len(ciphers)+2+2+9+name+4+5+5+2*len(extensions[extensions.index(5):])
    payload=((body+31)//32)*32+tag
    return dict(ciphers=ciphers,groups=groups,signatures=signatures,versions=versions,extensions=extensions,shares=shares,ech=dict(kdf=ids[0],aeads=ids[1:],maxName=name,tag=tag,enc=32,payload=payload,total=42+payload),alpn=alpn)

def derive_arm64(b):
    aes,other=take_slices(slices(b,'(*Config).cipherSuites'),2,'cipher slices missing')
    fips,t13,other13=take_slices(slices(b,make),3,'cipher slices missing')
    disabled=list(stores(b,'map.init.1',0xffc003e0,0x790003e0))
    c=validate_ciphers(aes,other,t13,other13,disabled)
    versions,restricted=take_slices(slices(b,'(*Config).supportedVersions'),2,'version slices missing')
    floors=[(w>>10)&4095 for pc,w in b.ops('(*Config).supportedVersions') if w&0xffc0001f==0x7100001f and (w>>10)&4095 in versions]
    versions=validate_versions(versions,floors)
    moves=lambda n:[x for _,_,x in b.moves(n)]
    g=moves('curvePreferenceOrder'); pred='defaultCurveEnabled'; enabled=moves(pred)
    adds=[(pc,a) for pc,a,k in b.refs(pred) if k=='add']
    check(len(adds)==1,'group gates')
    pc,tab=adds[0]
    try:
        mask=b.data(tab,7)
    except ValueError:
        mask=None
    groups=validate_groups(g,enabled,mask)
    shares=validate_shares(groups,moves('(*Config).clientKeyShares')[-2:])
    sigs=validate_signatures(moves('enabledSignatureAlgorithms'))
    validate_public(c,groups,versions)
    calls=[pc for pc,n in b.calls('advertisedSignatureAlgorithms') if n=='crypto/tls.enabledSignatureAlgorithms']
    check(len(calls)==3 and get('<3I',b.data(calls[-1]+4,12))==(0xaa1f03e3,0xaa1f03e4,0xaa1f03e5),'default ext50 return registers')
    exts=validate_extensions([(v>>8)|(v&255)<<8 for v in stores(b,marshal,0xffe0fc00,0x78206800)])
    check('crypto/tls.'+grease in dict(b.calls(make)).values(),'missing GREASE call')
    ech_calls=[p for p,n in b.calls(grease) if n=='crypto/tls.encodeInnerClientHello']
    check(len(ech_calls)==1,'missing inner ECH call')
    call=ech_calls[0]
    name=imm(get('<I',b.data(call-4,4))[0]); add=get('<I',b.data(call+8,4))[0]
    check(name and add&0xffc003ff==0x91000022,'inner size and tag arithmetic')
    tag=add>>10&4095
    globals=[a for _,a,k in b.refs(grease) if k=='ldr'][:4]
    ids=[get('<H',b.data(get('<Q',b.data(a,8))[0]+off,2))[0] for a,off in zip(globals,[8,24,24,24])]
    methods=[b.names.get(get('<Q',b.data(a+24,8))[0]) for _,a,k in b.refs(grease) if k=='add']
    return build_profile(c,groups,shares,sigs,versions,exts,ids,methods,name,tag,extract_alpn(b))

def derive_amd64(b):
    a=Amd64Ops(b)
    aes,other=take_slices(a.slices('(*Config).cipherSuites'),2,'cipher slices missing')
    fips,t13,other13=take_slices(a.slices(make),3,'cipher slices missing')
    disabled=[v for _,v,sz,_,_,_,_ in a.imm_stores('map.init.1') if sz==2]
    c=validate_ciphers(aes,other,t13,other13,disabled)
    vers=a.slices('(*Config).supportedVersions')
    check(vers,'version slices missing')
    versions=max(vers,key=len)
    floors=[v for _,v in a.cmpw_imms('(*Config).supportedVersions') if v in versions]
    versions=validate_versions(versions,floors)
    g=[]
    for _,_,v in a.movabs('curvePreferenceOrder'):
        g+=list(get('<4H',struct.pack('<Q',v)))
    enabled=[v for _,v in a.cmpw_imms('defaultCurveEnabled') if v in g]
    mask=None
    for _,t,k in a.refs('defaultCurveEnabled'):
        if k=='add':
            try:
                bts=b.data(t,7)
                if all(x<=1 for x in bts): mask=bts; break
            except ValueError: pass
    groups=validate_groups(g,enabled,mask)
    shares=None
    for _,v,sz,_,_,_,_ in a.imm_stores('(*Config).clientKeyShares'):
        if sz==4:
            ws=list(get('<2H',struct.pack('<I',v)))
            if all(w in g for w in ws): shares=ws
    shares=validate_shares(groups,shares)
    sigs=[]
    for _,v,sz,disp,_,modrm,_ in a.imm_stores('enabledSignatureAlgorithms'):
        if sz==2: sigs.append(v)
        elif sz==4 and disp==2 and modrm==64: sigs+=list(get('<2H',struct.pack('<I',v)))
    for _,_,v in a.movabs('enabledSignatureAlgorithms'):
        sigs+=list(get('<4H',struct.pack('<Q',v)))
    sigs=validate_signatures(sigs)
    validate_public(c,groups,versions)
    exts=[]
    for _,v,sz,disp,sib,_,_ in a.imm_stores(marshal):
        if sz==2 and sib is not None and disp==0 and ((sib>>6)&3)==0 and v!=0:
            exts.append((v>>8)|(v&255)<<8)
    exts=validate_extensions(exts)
    calls=a.calls(grease)
    check('crypto/tls.'+grease in dict(a.calls(make)).values(),'missing GREASE call')
    callpc=[p for p,n in calls if n=='crypto/tls.encodeInnerClientHello']
    check(len(callpc)==1,'missing inner ECH call')
    callpc=callpc[0]
    data,pc=b.raw(grease)
    back=data[callpc-pc-5:callpc-pc]
    check(len(back)==5 and 0xb8<=back[0]<=0xbf,'inner size arithmetic')
    name=get('<I',back[1:5])[0]
    tail=data[callpc-pc+5:]
    tag=None
    for i in range(len(tail)-3):
        if tail[i]==0x48 and tail[i+1]==0x8d:
            modrm=tail[i+2]
            if modrm>>6==1 and (modrm&7)!=4:
                tag=struct.unpack_from('<b',tail,i+3)[0]
                if 0<tag<64: break
    check(name and tag,'inner size and tag arithmetic')
    globals_=[t for p,t,k in a.refs(grease) if k=='ldr'][:4]
    ids=[get('<H',b.data(get('<Q',b.data(gl,8))[0]+off,2))[0] for gl,off in zip(globals_,[8,24,24,24])]
    methods=[b.names.get(get('<Q',b.data(t+24,8))[0]) for p,t,k in a.refs(grease) if k=='add']
    return build_profile(c,groups,shares,sigs,versions,exts,ids,methods,name,tag,extract_alpn(b))

def derive(b):
    if b.arch=='arm64': return derive_arm64(b)
    if b.arch=='amd64': return derive_amd64(b)
    check(False,'unsupported architecture '+str(b.arch))

if __name__=='__main__':print(json.dumps(derive(Binary(sys.argv[1]))))
