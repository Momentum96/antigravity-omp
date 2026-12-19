import sys,struct,mmap,hashlib,json
from struct import unpack_from as get

def check(cond, reason):
    if not cond: raise SystemExit('unsupported TLS shape: '+reason)

def android_rela(b,off,size,want,out):
    check(size>=4 and b[off:off+4]==b'APS2','invalid Android packed relocation magic')
    view=memoryview(b)[off:off+size]
    i=4
    def sleb(i):
        r=0;s=0
        while True:
            check(i<len(view),'truncated Android packed relocation')
            x=view[i];i+=1;r|=(x&0x7f)<<s;s+=7
            if not x&0x80:
                if x&0x40:r|=-(1<<s)
                return r,i
    count,i=sleb(i); offset,i=sleb(i); addend=0; remaining=count
    check(count>0 and remaining<0x1000000,'Android packed relocation count')
    while remaining>0:
        gsize,i=sleb(i); flags,i=sleb(i); check(gsize>0 and gsize<=remaining,'Android packed relocation group')
        goff=0;ginfo=0;has_addend=bool(flags&8);grouped_addend=has_addend and bool(flags&4)
        if flags&2:goff,i=sleb(i)
        if flags&1:ginfo,i=sleb(i)
        if not has_addend:addend=0
        if grouped_addend:
            ad,i=sleb(i); addend+=ad
        for _ in range(gsize):
            if flags&2:d=goff
            else:d,i=sleb(i)
            offset+=d
            if flags&1:info=ginfo
            else:info,i=sleb(i)
            if has_addend and not grouped_addend:
                ad,i=sleb(i); addend+=ad
            if info&0xffffffff==want:out[offset]=addend
        remaining-=gsize
    check(i==len(view),'trailing Android packed relocation bytes')

class Binary:
    def __init__(self,path):
        with open(path,'rb') as f: self.b=b=mmap.mmap(f.fileno(),0,access=mmap.ACCESS_READ)
        self.maps=[]; self.relocs={}; self.kind=None; self.arch=None
        if get('<II',b)==(0xfeedfacf,0x100000c):
            self.kind='macho'; self.arch='arm64'
        elif get('<II',b)==(0xfeedfacf,0x1000007):
            self.kind='macho'; self.arch='amd64'
        if self.kind=='macho':
            off=32; secs=[]; text=None
            for i in range(get('<I',b,16)[0]):
                cmd,size=get('<II',b,off)
                if cmd==25:
                    for j in range(get('<I',b,off+64)[0]):
                        name,seg,addr,n,start=get('<16s16sQQI',b,off+72+j*80)
                        if start:
                            secs.append((seg.rstrip(b'\0'),name.rstrip(b'\0')))
                            self.maps.append((addr,n,start))
                            if seg.rstrip(b'\0')==b'__TEXT' and name.rstrip(b'\0')==b'__text': text=addr
                off+=size
        elif b[:4]==b'\x7fELF' and b[4]==2 and b[5]==1:
            self.kind='elf'; mach=get('<H',b,18)[0]
            check(mach in (62,183),'ELF architecture must be amd64 or arm64')
            self.arch='amd64' if mach==62 else 'arm64'
            phoff=get('<Q',b,32)[0]; pes=get('<H',b,54)[0]; phn=get('<H',b,56)[0]
            shoff=get('<Q',b,40)[0]; shes=get('<H',b,58)[0]; shn=get('<H',b,60)[0]; shstr=get('<H',b,62)[0]
            for i in range(phn):
                ptype,flags,offset,vaddr,paddr,filesz,memsz,align=get('<IIQQQQQQ',b,phoff+i*pes)
                if ptype==1: self.maps.append((vaddr,filesz,offset))
            text=None
            shstr_off=get('<Q',b,shoff+shstr*shes+24)[0] if shoff and shn and shstr<shn else 0
            reltype=0x403 if self.arch=='arm64' else 8
            for i in range(shn if shoff else 0):
                no,ty,fl,addr,off,size,link,info,align,ents=get('<IIQQQQIIQQ',b,shoff+i*shes)
                name=b[shstr_off+no:b.find(b'\0',shstr_off+no)] if shstr_off else b''
                if name==b'.text': text=addr
                if name==b'.rela.dyn' and ty==4 and ents==24:
                    for j in range(0,size,24):
                        ro,ri,ra=get('<QQq',b,off+j)
                        if ri&0xffffffff==reltype:self.relocs[ro]=ra
                elif name==b'.rela.dyn' and ty==0x60000002:
                    android_rela(b,off,size,reltype,self.relocs)
            if text is None:
                for i in range(phn):
                    ptype,flags,offset,vaddr,paddr,filesz,memsz,align=get('<IIQQQQQQ',b,phoff+i*pes)
                    if ptype==1 and flags&1:
                        text=vaddr+(0x1000 if offset==0 else 0); break
        elif b[:2]==b'MZ':
            self.kind='pe'; lfanew=get('<I',b,0x3c)[0]
            mach=get('<H',b,lfanew+4)[0]
            check(mach in (0x8664,0xaa64),'PE architecture must be amd64 or arm64')
            self.arch='amd64' if mach==0x8664 else 'arm64'
            nsec=get('<H',b,lfanew+6)[0]; optsize=get('<H',b,lfanew+20)[0]; opt=lfanew+24
            check(get('<H',b,opt)[0]==0x20b,'requires PE32+ image')
            imagebase=get('<Q',b,opt+24)[0]; soff=opt+optsize; text=None
            for i in range(nsec):
                o=soff+i*40; name=b[o:o+8].rstrip(b'\0').decode(errors='replace')
                vsize,vaddr,rawsize,rawptr=get('<IIII',b,o+8)
                if rawsize: self.maps.append((imagebase+vaddr,rawsize,rawptr))
                if name=='.text': text=imagebase+vaddr
        else:
            check(False,'requires Mach-O, ELF64 little-endian, or PE32+ binary')
        check(text is not None,'missing .text section')
        self.minlc=4 if self.arch=='arm64' else 1
        magic=bytes.fromhex('f1ffffff0000')+bytes([self.minlc,8])
        pcln_file=b.find(magic)
        check(pcln_file>=0,'no Go pclntab magic')
        pcln_va=None
        for a,size,off in self.maps:
            if off<=pcln_file<off+size: pcln_va=a+pcln_file-off; break
        check(pcln_va is not None,'pclntab not mapped')
        text_ptr=None
        relbase=None
        for ro,ra in self.relocs.items():
            if ra==pcln_va: relbase=ro; break
        if relbase is not None:
            text_ptr=self.relocs.get(relbase+176)
            if text_ptr is None:
                try:
                    p=self.file(relbase+176,8); text_ptr=get('<Q',b,p)[0]
                except ValueError:
                    text_ptr=None
        if not text_ptr:
            pat=struct.pack('<Q',pcln_va); st=0
            while True:
                i=b.find(pat,st)
                if i<0: break
                st=i+1
                try:
                    v=get('<Q',b,i+176)[0]
                except struct.error:
                    break
                if v>=0x1000 and any(a<=v<a+size for a,size,off in self.maps):
                    text_ptr=v; break
        check(text_ptr,'no moduledata text pointer')
        self.text=text_ptr
        off=pcln_file; count,_,_,names,_,_,_,ft=get('<8Q',b,off+8)
        self.names={}; self.fn={}; self.extra_fns={}
        for j in range(count):
            pc,idx,end=get('<III',b,off+ft+8*j)
            k=off+names+get('<i',b,off+ft+idx+4)[0]
            name=b[k:b.find(b'\0',k)].decode(errors='replace')
            self.names[self.text+pc]=name
            if name.startswith('crypto/tls.'): self.fn[name[11:]]=(self.text+pc,self.text+end)
            if 'adjustNextProtos' in name or 'stripHTTP2NextProto' in name:
                self.extra_fns[name]=(self.text+pc,self.text+end)
    def file(self,addr,n=1):
        for a,size,p in self.maps:
            if a<=addr and addr+n<=a+size:return p+addr-a
        raise ValueError(hex(addr))
    def data(self,addr,n):
        p=self.file(addr,n); raw=bytearray(self.b[p:p+n])
        if self.relocs:
            q=(addr+7)&~7
            while q<addr+n:
                if q+8<=addr+n and q in self.relocs:
                    raw[q-addr:q-addr+8]=struct.pack('<Q',self.relocs[q])
                q+=8
        return bytes(raw)
    def raw(self,name):
        check(name in self.fn,'missing crypto/tls.'+name)
        a,b=self.fn[name]
        p=self.file(a,b-a)
        return self.b[p:p+(b-a)],a
    # ARM64 helpers
    def ops(self,name):
        check(self.arch=='arm64','ARM64 ops requested for '+str(self.arch))
        check(name in self.fn,'missing crypto/tls.'+name)
        a,b=self.fn[name]
        for i,(w,) in enumerate(struct.iter_unpack('<I',self.data(a,b-a))):yield a+i*4,w
    def refs(self,name):
        if self.arch!='arm64' or name not in self.fn: return
        ops=list(self.ops(name))
        for (pc,w),(_,n) in zip(ops,ops[1:]):
            if w&0x9f000000!=0x90000000 or (n>>5)&31!=w&31:continue
            page=(pc&~4095)+signed(((w>>29)&3)|(((w>>5)&0x7ffff)<<2),21)*4096
            if n&0xffc00000==0x91000000:yield pc,page+((n>>10)&4095),'add'
            if n&0xffc00000==0xf9400000:yield pc,page+8*((n>>10)&4095),'ldr'
    def calls(self,name):
        if self.arch!='arm64': return
        if name not in self.fn:return
        for pc,w in self.ops(name):
            if w>>26==37:yield pc,self.names.get(pc+4*signed(w&0x3ffffff,26),'?')
    def moves(self,name):
        if self.arch!='arm64': return
        for pc,w in self.ops(name):
            if w&0x7f800000 in (0x52800000,0x72800000):yield pc,w&31,(w>>5)&65535

X86_PREFIXES=(0xf0,0xf2,0xf3,0x2e,0x36,0x3e,0x26,0x64,0x65,0x66,0x67)

def x86_prefix(ins):
    j=0; rex=0; p66=False
    while j<len(ins) and (ins[j] in X86_PREFIXES or 0x40<=ins[j]<=0x4f):
        if 0x40<=ins[j]<=0x4f: rex=ins[j]
        elif ins[j]==0x66: p66=True
        j+=1
    return j,rex,p66

def x86_len(data,i,n):
    j=i; p66=False; p67=False; rex=0
    while j<n:
        c=data[j]
        if c==0x66: p66=True
        elif c==0x67: p67=True
        elif c in (0xf0,0xf2,0xf3,0x2e,0x36,0x3e,0x26,0x64,0x65): pass
        elif 0x40<=c<=0x4f: rex=c
        else: break
        j+=1
    if j>=n: return None
    op=data[j]; j+=1
    def modrm(imm=0):
        nonlocal j
        m=data[j]; j+=1
        mod=m>>6; rm=m&7
        if mod!=3 and rm==4:
            sib=data[j]; j+=1
            if mod==0 and (sib&7)==5: j+=4
        if mod==0 and rm==5: j+=4
        elif mod==1: j+=1
        elif mod==2: j+=4
        j+=imm
    if op==0x0f:
        if j>=n: return None
        op2=data[j]; j+=1
        if op2==0x38: j+=1; modrm(); return j
        if op2==0x3a: j+=1; modrm(1); return j
        if op2==0x0f: modrm(1); return j
        if op2 in (0x05,0x06,0x07,0x08,0x09,0x0b,0x30,0x31,0x32,0x33,0x34,0x35,0x37,0x77,0xa0,0xa1,0xa2,0xa8,0xa9,0xaa) or 0xc8<=op2<=0xcf:
            return j
        if 0x80<=op2<=0x8f: return j+(2 if p66 else 4)
        modrm(1 if op2 in (0x70,0x71,0x72,0x73,0xa4,0xac,0xba,0xc2,0xc4,0xc5,0xc6) else 0)
        return j
    if op in (0xc4,0xc5,0x62):
        if op==0xc5:
            if j>=n: return None
            mp=1; j+=1
        elif op==0xc4:
            if j+1>=n: return None
            mp=data[j]&0x1f; j+=2
        else:
            if j+2>=n: return None
            mp=data[j]&7; j+=3
        if j>=n: return None
        op2=data[j]; j+=1
        if mp==1:
            if op2==0x77: return j
            modrm(1 if op2 in (0x70,0x71,0x72,0x73,0xa4,0xac,0xba,0xc2,0xc4,0xc5,0xc6) else 0)
            return j
        if mp==2: modrm(); return j
        if mp==3: modrm(1); return j
        return None
    if op in (0x00,0x01,0x02,0x03,0x08,0x09,0x0a,0x0b,0x10,0x11,0x12,0x13,0x18,0x19,0x1a,0x1b,0x20,0x21,0x22,0x23,0x28,0x29,0x2a,0x2b,0x30,0x31,0x32,0x33,0x38,0x39,0x3a,0x3b,0x63,0x84,0x85,0x86,0x87,0x88,0x89,0x8a,0x8b,0x8c,0x8d,0x8e,0x8f,0xd0,0xd1,0xd2,0xd3,0xfe,0xff):
        modrm(); return j
    if 0x50<=op<=0x5f or 0x90<=op<=0x9f or 0x6c<=op<=0x6f or op in (0xa4,0xa5,0xa6,0xa7,0xaa,0xab,0xac,0xad,0xae,0xaf,0xc3,0xc9,0xcb,0xcc,0xce,0xcf,0xd7,0xec,0xed,0xee,0xef,0xf1,0xf4,0xf5,0xf8,0xf9,0xfa,0xfb,0xfc,0xfd):
        return j
    if op in (0x04,0x0c,0x14,0x1c,0x24,0x2c,0x34,0x3c,0x6a,0xa8,0xcd,0xe4,0xe5,0xe6,0xe7) or 0x70<=op<=0x7f or 0xe0<=op<=0xe3 or op==0xeb:
        return j+1
    if op in (0xc2,0xca): return j+2
    if op==0xc8: return j+3
    if op in (0x05,0x0d,0x15,0x1d,0x25,0x2d,0x35,0x3d,0x68,0xa9,0xe8,0xe9): return j+(2 if p66 else 4)
    if 0xa0<=op<=0xa3: return j+(4 if p67 else 8)
    if 0xb0<=op<=0xb7: return j+1
    if 0xb8<=op<=0xbf: return j+(2 if p66 else 8 if rex&8 else 4)
    if op in (0x80,0x83,0xc0,0xc1,0xc6,0x6b): modrm(1); return j
    if op in (0x81,0xc7,0x69): modrm(2 if p66 else 4); return j
    if op in (0xf6,0xf7):
        reg=(data[j]>>3)&7; modrm()
        return j+(1 if op==0xf6 else 2 if p66 else 4) if reg<2 else j
    return None

def x86_insns(data,pc=0):
    i=0; n=len(data)
    while i<n:
        k=x86_len(data,i,n)
        check(k is not None,'unknown amd64 opcode at %#x'%(pc+i))
        yield pc+i,data[i:k]; i=k

class Amd64Ops:
    def __init__(self,b): self.b=b
    def insns(self,name):
        data,pc=self.b.raw(name)
        yield from x86_insns(data,pc)
    def refs(self,name):
        out=[]
        for pc,ins in self.insns(name):
            j,rex,p66=x86_prefix(ins)
            if j>=len(ins): continue
            op=ins[j]
            if op not in (0x8b,0x8d,0x89,0x8a,0x88,0x03,0x2b,0x3b,0x85): continue
            if j+6>len(ins) or ins[j+1]&0xc7!=0x05: continue
            target=pc+len(ins)+get('<i',ins,j+2)[0]
            kind='add' if op==0x8d else ('store' if op in (0x89,0x88) else 'ldr')
            if any(t==target and abs(pc0-pc)<=2 for pc0,t,k in out): continue
            out.append((pc,target,kind))
        return out
    def calls(self,name):
        out=[]
        for pc,ins in self.insns(name):
            j,rex,p66=x86_prefix(ins)
            if j<len(ins) and ins[j]==0xe8 and len(ins)-j==5:
                t=pc+len(ins)+get('<i',ins,j+1)[0]
                if t in self.b.names: out.append((pc+j,self.b.names[t]))
        return out
    def movabs(self,name):
        out=[]
        for pc,ins in self.insns(name):
            j,rex,p66=x86_prefix(ins)
            if j<len(ins) and rex&8 and 0xb8<=ins[j]<=0xbf and j+9==len(ins):
                out.append((pc,ins[j]-0xb8,get('<Q',ins,j+1)[0]))
        return out
    def imm_stores(self,name):
        out=[]
        for pc,ins in self.insns(name):
            j,rex,p66=x86_prefix(ins)
            if j<len(ins) and ins[j]==0xc7:
                k,mem,disp,sib,modrm,reg,rm=parse_modrm(ins,j+1)
                sz=2 if p66 else 4
                if mem and k+sz==len(ins):
                    v=get('<H' if sz==2 else '<I',ins,k)[0]
                    out.append((pc,v,sz,disp,sib,modrm,mem))
        return out
    def cmpw_imms(self,name):
        out=[]
        for pc,ins in self.insns(name):
            j,rex,p66=x86_prefix(ins)
            if not p66 or j>=len(ins) or rex&8: continue
            op=ins[j]
            if op==0x3d:
                if j+3<=len(ins): out.append((pc,get('<H',ins,j+1)[0]))
            elif op in (0x81,0x83):
                k,mem,disp,sib,modrm,reg,rm=parse_modrm(ins,j+1)
                if reg==7:
                    v=get('<H',ins,k)[0] if op==0x81 else signed(ins[k],8)&0xffff
                    out.append((pc,v))
        return out
    def slices(self,name):
        out=[]
        for _,a,_ in self.refs(name):
            try:
                ptr,n,cap=get('<3Q',self.b.data(a,24))
                if 0<n==cap and n<=64:
                    vals=list(get('<%dH'%n,self.b.data(ptr,2*n)))
                    if vals not in out: out.append(vals)
            except (ValueError,struct.error): continue
        return out

def parse_modrm(data,i):
    modrm=data[i]; mod=modrm>>6; reg=(modrm>>3)&7; rm=modrm&7; i+=1
    sib=None; disp=0
    if mod!=3 and rm==4:
        sib=data[i]; i+=1
        if mod==0 and (sib&7)==5: disp=get('<i',data,i)[0]; i+=4
        elif mod==1: disp=get('<b',data,i)[0]; i+=1
        elif mod==2: disp=get('<i',data,i)[0]; i+=4
    elif mod==0 and rm==5:
        disp=get('<i',data,i)[0]; i+=4
    else:
        if mod==1: disp=get('<b',data,i)[0]; i+=1
        elif mod==2: disp=get('<i',data,i)[0]; i+=4
    return i,mod!=3,disp,sib,modrm,reg,rm

def signed(x,n):return (x^(1<<(n-1)))-(1<<(n-1))
