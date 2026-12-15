# antigravity-omp

Google Antigravity를 OMP에서 사용하는 확장입니다. 계정에서 제공되는 Gemini, Claude, GPT-OSS 모델을 사용합니다.

## 요구 사항

- Bun과 OMP
- 읽을 수 있는 지원 `agy` 바이너리(`PATH`·일반 설치 위치·OMP 관리 디렉터리의 `agy`, 또는 `PI_AGY_PATH` 지정 경로)가 네이티브 HTTP 사이드카 빌드에 필요합니다. 사이드카는 이 바이너리에서 TLS 프로필을 정적으로 추출하므로 읽을 수 있는 지원 바이너리가 없으면 요청을 처리할 수 없습니다. 추출·빌드 실패를 진단하려면 `bun run build:go`를 실행합니다(상세 오류 출력 후 실패 시 0이 아닌 코드로 종료).
- Go(첫 요청 시 공개 Go 1.27.5와 `GOEXPERIMENT=boringcrypto`로 네이티브 HTTP 사이드카를 자동 빌드·캐시; `go`가 PATH에 있거나 기본 설치 위치에 있어야 함)
- Python 3(선택된 `agy` 바이너리에서 정적 TLS 프로필 추출)
- Linux: C 컴파일러(`gcc` 또는 `clang`) 필요. Linux에서는 `CGO_ENABLED=1`로 Go의 BoringCrypto cgo 백엔드를 빌드하며, macOS와 Windows는 `CGO_ENABLED=0`을 사용합니다.

## 설치 및 사용

이 저장소 디렉터리에서 실행합니다.

```sh
bun install
omp install .
```

OMP를 다시 시작하고 `/login`에서 Google Antigravity에 로그인한 뒤 모델을 선택합니다. `/usage`를 열고 Enter를 누르면 로그인한 Antigravity 계정별 쿼터와 다음 초기화까지 남은 시간을 볼 수 있습니다. 터미널에서는 `omp usage --provider google-antigravity`를 실행합니다.

## 현재 동작 상태

- 모든 업스트림 HTTP/HTTPS 요청은 Go 사이드카(`native-http/main.go`)가 처리합니다. 요청/응답 gzip, 리다이렉트, HTTP/HTTPS CONNECT 프록시, CA·클라이언트 인증서, 연결 풀, TLS 협상, SSE 스트리밍과 취소를 Go가 소유하며 Node HTTPS 대체 경로는 없습니다. 클라이언트 인증서 키 passphrase는 레거시 암호화 PEM과 PKCS#8 PBES2 AES-CBC를 지원합니다.
- JavaScript `checkServerIdentity` 콜백은 사전 점검(preflight)이 아니라 실제 목적지 TLS 핸드셰이크 중 Go의 `VerifyConnection`에서 루프백 확인 엔드포인트를 통해 실행됩니다. 리다이렉트나 새 연결처럼 새 TLS 핸드셰이크가 필요할 때마다 다시 호출되며, 콜백별로 별도 verify URL을 써서 연결 풀을 분리합니다.
- Go는 HTTPS 프록시 연결의 TLS 설정을 목적지 TLS 설정과 분리합니다. 프록시 정책은 요청·리다이렉트 홉마다 전체 프록시 환경 변수와 `NO_PROXY`를 기준으로 해석하며, 전송 풀 키에는 TLS·프록시 모드/URL·전체 프록시 환경·타임아웃·`http2` 설정이 포함됩니다.
- 응답 gzip 디코딩은 지연됩니다. 상태 코드와 헤더는 gzip 헤더를 읽기 전에 먼저 전달되고, Go가 디코더를 연결하면 전달 메타데이터에서 `Content-Encoding`과 `Content-Length`를 제거합니다. 압축 요청이 리다이렉트 없이 HTTP 415를 받으면 415 응답 본문을 즉시 닫고 같은 호스트에서 압축을 끈 뒤 원본 본문으로 한 번 재시도합니다.
- `agy` 정체성(버전, changelist, telemetry 속성)과 ClientHello 프로필은 실행 없이 선택된 바이너리에서 정적으로 추출합니다. Mach-O thin, ELF64(PIE·정적, Android APS2 압축 재배치 포함), PE32+의 arm64/amd64를 지원하며, 현재 1.5.31 플랫폼 바이너리 전체가 동일한 프로필을 냅니다.
- 선택된 `agy` 바이너리가 바뀌거나 추출기·브리지 소스가 바뀌면 캐시를 무효화해 다시 추출·빌드합니다. 동시 콜드 빌드는 하나의 진행 중 빌드를 공유하고, 소스 변경은 파일 stat 서명으로 감지합니다. 형식·함수 형태·프로필 검증이 실패하면 오래된 바이너리로 대체하지 않고 요청을 실패시킵니다.
- CCPA 트래픽은 HTTP/1.1(`http/1.1`) ALPN을 쓰고, OAuth userinfo 요청만 HTTP/2(`h2,http/1.1`) ALPN을 사용합니다.

상세 주의사항과 검증 범위는 [AGY-PROTOCOL.md](AGY-PROTOCOL.md)를 참고하세요.

## 검증

```sh
bun run check
bun run lint
bun test
cd native-http && go test ./...
```

Go 사이드카만 따로 빌드하거나 추출·빌드 실패를 진단하려면 `bun run build:go`를 실행합니다. 이 명령은 추출기·Go 빌드 오류를 상세히 출력하고 실패 시 0이 아닌 코드로 종료합니다. 다운로드한 플랫폼 바이너리 검증은 `AGY_PLATFORM_BINARIES=/tmp/agy-platforms bun test native-platform.test.ts`로 실행할 수 있습니다. 이 환경 변수가 없어도 `native-platform.test.ts`의 지원하지 않는 바이너리 형식 거부 테스트는 실행되고, 플랫폼 바이너리 비교만 건너뜁니다.
