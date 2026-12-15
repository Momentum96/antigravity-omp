# antigravity-omp

Google Antigravity를 OMP에서 사용하는 확장입니다. 계정에서 제공되는 Gemini, Claude, GPT-OSS 모델을 사용합니다.

## 요구 사항

- Bun과 OMP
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

- 모든 업스트림 HTTP/HTTPS 요청은 Go 사이드카(`native-http/main.go`)가 처리합니다. 요청/응답 gzip, 리다이렉트, HTTP/HTTPS CONNECT 프록시, CA·클라이언트 인증서, 연결 풀, TLS 협상, SSE 스트리밍과 취소를 Go가 소유하며 Node HTTPS 대체 경로는 없습니다.
- `agy` 정체성(버전, changelist, telemetry 속성)과 ClientHello 프로필은 실행 없이 선택된 바이너리에서 정적으로 추출합니다. Mach-O thin, ELF64(PIE·정적, Android APS2 압축 재배치 포함), PE32+의 arm64/amd64를 지원하며, 현재 1.5.31 플랫폼 바이너리 전체가 동일한 프로필을 냅니다.
- 선택된 `agy` 바이너리가 바뀌거나 추출기·브리지 코드가 바뀌면 캐시를 무효화해 다시 추출·빌드합니다. 형식·함수 형태·프로필 검증이 실패하면 오래된 바이너리로 대체하지 않고 요청을 실패시킵니다.
- CCPA 트래픽은 HTTP/1.1(`http/1.1`) ALPN을 쓰고, OAuth userinfo 요청만 HTTP/2(`h2,http/1.1`) ALPN을 사용합니다.

상세 주의사항과 검증 범위는 [AGY-PROTOCOL.md](AGY-PROTOCOL.md)를 참고하세요.

## 검증

```sh
bun run check
bun run lint
bun test
```

Go 사이드카만 따로 빌드하려면 `bun run build:go`를 실행합니다. 다운로드한 플랫폼 바이너리 검증은 `AGY_PLATFORM_BINARIES=/tmp/agy-platforms bun test native-platform.test.ts`로 실행할 수 있습니다.
