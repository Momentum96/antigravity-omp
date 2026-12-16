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

class Amd64Ops:
    def __init__(self,b): self.b=b
    def refs(self,name):
        data,pc=self.b.raw(name); out=[]; n=len(data)
        for i in range(n-3):
            j=i; rex=0
            if 0x40<=data[j]<=0x4f: rex=data[j]; j+=1
            if j<n and data[j]==0x66: j+=1
            if j+6>n: continue
            op=data[j]
            if op not in (0x8b,0x8d,0x89,0x8a,0x88,0x03,0x2b,0x3b,0x85): continue
            modrm=data[j+1]
            if modrm&0xc7!=0x05: continue
            disp=get('<i',data,j+2)[0]
            target=pc+j+6+disp
            kind='add' if op==0x8d else ('store' if op in (0x89,0x88) else 'ldr')
            start=pc+i
            if any(t==target and abs(pc0-start)<=2 for pc0,t,k in out): continue
            out.append((start,target,kind))
        return out
    def calls(self,name):
        data,pc=self.b.raw(name); out=[]; n=len(data); i=0
        while i+5<=n:
            if data[i]==0xe8:
                rel=get('<i',data,i+1)[0]; t=pc+i+5+rel
                if t in self.b.names: out.append((pc+i,self.b.names[t])); i+=5; continue
            i+=1
        return out
    def movabs(self,name):
        data,pc=self.b.raw(name); out=[]; i=0; n=len(data)
        while i+10<=n:
            if 0x40<=data[i]<=0x4f and data[i]&8 and 0xb8<=data[i+1]<=0xbf:
                v=get('<Q',data,i+2)[0]; out.append((pc+i,data[i+1]-0xb8,v)); i+=10; continue
            i+=1
        return out
    def imm_stores(self,name):
        data,pc=self.b.raw(name); out=[]; n=len(data); i=0
        while i+2<n:
            j=i; p66=False
            if data[j]==0x66: p66=True; j+=1
            if j<n and 0x40<=data[j]<=0x4f: j+=1
            if j+1<n and data[j]==0xc7:
                k,mem,disp,sib,modrm,reg,rm=parse_modrm(data,j+1)
                sz=2 if p66 else 4
                if mem and k+sz<=n:
                    v=get('<H' if sz==2 else '<I',data,k)[0]
                    out.append((pc+i,v,sz,disp,sib,modrm,mem)); i=k+sz; continue
            i+=1
        return out
    def cmpw_imms(self,name):
        data,pc=self.b.raw(name); out=[]; n=len(data); i=0
        while i+2<n:
            if data[i]!=0x66:
                i+=1; continue
            j=i+1; rex=0
            if j<n and 0x40<=data[j]<=0x4f:
                rex=data[j]; j+=1
            if j+1>=n:
                i+=1; continue
            op=data[j]
            if op==0x3d:
                size=4 if rex&8 else 2
                if j+1+size<=n:
                    if not rex&8: out.append((pc+i,get('<H',data,j+1)[0]))
                    i=j+1+size; continue
            elif op in (0x81,0x83):
                try:
                    k,mem,disp,sib,modrm,reg,rm=parse_modrm(data,j+1)
                except (IndexError,struct.error):
                    break
                size=4 if rex&8 and op==0x81 else 1 if op==0x83 else 2
                if k+size<=n:
                    if not rex&8 and reg==7:
                        v=get('<H',data,k)[0] if op==0x81 else signed(data[k],8)&0xffff
                        out.append((pc+i,v))
                    i=k+size; continue
            i+=1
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
