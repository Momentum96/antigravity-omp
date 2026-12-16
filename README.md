# antigravity-omp

Google Antigravity 계정에서 제공하는 Gemini, Claude, GPT-OSS 모델을 OMP에서 사용하는 확장입니다.

## 요구 사항

- Bun과 OMP.
- 읽을 수 있는 지원 `agy` 바이너리. 확장은 이 바이너리에서 `agy` 정체성 정보와 TLS 프로필을 정적으로 추출합니다. `PI_AGY_PATH`, `PATH`, 일반 설치 위치, `~/.omp/antigravity-cli/bin/<version>/agy` 순서로 찾습니다. 지원하는 바이너리가 없으면 요청을 처리할 수 없습니다.
- Go. 확장은 첫 요청 때 로컬 HTTP 서버인 Go 사이드카를 자동으로 빌드하고 캐시합니다. 빌드는 Go 1.27.5 툴체인과 `GOEXPERIMENT=boringcrypto`를 씁니다. `go` 명령이 `PATH`나 기본 설치 위치에 있어야 합니다.
- Python 3. `agy` 바이너리에서 TLS 프로필을 정적으로 추출할 때 씁니다.
- Linux에서는 `gcc`나 `clang` 같은 C 컴파일러. Linux에서는 Go BoringCrypto 백엔드가 필요하므로 `CGO_ENABLED=1`로 빌드합니다. macOS와 Windows에서는 `CGO_ENABLED=0`으로 빌드합니다.

## 설치와 사용

저장소 디렉터리에서 실행합니다.

```sh
bun install
omp install .
```

OMP를 다시 시작하고 `/login`에서 Google Antigravity에 로그인한 뒤 모델을 선택합니다. `/usage`를 열고 Enter를 누르면 로그인한 Antigravity 계정별 쿼터와 다음 초기화까지 남은 시간을 볼 수 있습니다. 터미널에서는 `omp usage --provider google-antigravity`를 실행합니다.

## 동작 방식

### 요청 처리

모든 업스트림 HTTP와 HTTPS 요청은 Go 사이드카가 처리합니다. 사이드카 코드는 `native-http/main.go`에 있습니다. 요청과 응답의 gzip 압축, 리다이렉트, HTTP와 HTTPS CONNECT 프록시, CA와 클라이언트 인증서, 연결 풀, TLS 협상, SSE 스트리밍, 취소를 Go가 맡습니다. Node HTTPS 대체 경로는 없습니다. 클라이언트 인증서 키의 passphrase는 레거시 암호화 PEM과 PKCS#8 PBES2 AES-CBC를 지원합니다.

### 서버 인증서 검사

JavaScript `checkServerIdentity` 콜백은 실제 목적지 TLS 핸드셰이크 중에 실행됩니다. Go의 `VerifyConnection`이 루프백 확인 엔드포인트를 통해 콜백을 호출합니다. 리다이렉트나 새 연결처럼 새 TLS 핸드셰이크가 필요할 때마다 콜백을 다시 호출합니다. 콜백마다 별도의 확인 URL을 사용하므로 연결 풀도 따로 분리됩니다.

### 프록시와 연결 풀

Go는 HTTPS 프록시 연결의 TLS 설정을 목적지 TLS 설정과 분리합니다. 프록시 정책은 요청과 리다이렉트 홉마다 전체 프록시 환경 변수와 `NO_PROXY`를 기준으로 다시 계산합니다. 연결 풀 키에는 TLS 설정, 프록시 모드와 URL, 전체 프록시 환경 변수, 타임아웃, `http2` 설정이 들어갑니다.

### gzip 응답과 415 재시도

응답 gzip 디코딩은 지연됩니다. 상태 코드와 헤더는 gzip 헤더를 읽기 전에 먼저 전달됩니다. Go가 디코더를 연결하면 전달 메타데이터에서 `Content-Encoding`과 `Content-Length`를 제거합니다. 압축 요청이 리다이렉트 없이 HTTP 415를 받으면 415 응답 본문을 바로 닫습니다. 같은 호스트에 압축을 끄고 원본 본문으로 한 번 재시도합니다.

### `agy` 바이너리 추출

`agy` 정체성 정보와 ClientHello 프로필은 `agy` 바이너리를 실행하지 않고 정적으로 추출합니다. 정체성 정보에는 버전, changelist, telemetry 속성이 들어갑니다. 지원 형식은 Mach-O thin, ELF64, PE32+입니다. ELF64는 PIE와 정적 바이너리, Android APS2 압축 재배치를 포함합니다. PE32+는 arm64와 amd64를 지원합니다. 현재 1.5.31 플랫폼 바이너리는 모두 같은 프로필을 냅니다.

### 캐시와 빌드

선택한 `agy` 바이너리나 TLS 프로필 추출기, 사이드카 소스가 바뀌면 캐시를 무효화하고 다시 추출하고 빌드합니다. 동시에 시작한 콜드 빌드는 하나의 진행 중인 빌드를 공유합니다. 소스 변경은 파일 stat 서명으로 감지합니다. 형식, 함수 형태, 프로필 검증이 실패하면 오래된 바이너리로 대체하지 않고 요청을 실패시킵니다.

### HTTP 버전

CCPA 트래픽은 HTTP/1.1을 쓰므로 ALPN으로 `http/1.1`을 보냅니다. OAuth userinfo 요청만 HTTP/2를 쓰므로 ALPN으로 `h2,http/1.1`을 보냅니다.

상세 주의사항과 검증 범위는 [AGY-PROTOCOL.md](AGY-PROTOCOL.md)에 있습니다.

## 검증

```sh
bun run check
bun run lint
bun test
cd native-http && go test ./...
```

Go 사이드카만 빌드하거나 추출과 빌드 실패를 진단하려면 `bun run build:go`를 실행합니다. 이 명령은 추출기와 Go 빌드 오류를 자세히 출력하고 실패할 때 0이 아닌 코드로 끝납니다.

플랫폼 바이너리 비교는 `AGY_PLATFORM_BINARIES=/tmp/agy-platforms bun test native-platform.test.ts`로 실행합니다. 이 환경 변수가 없어도 `native-platform.test.ts`의 지원하지 않는 바이너리 형식 거부 테스트는 실행됩니다. 플랫폼 바이너리 비교만 건너뜁니다.
