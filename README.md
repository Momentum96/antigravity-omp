# antigravity-omp

Google Antigravity 계정의 Gemini, Claude, GPT-OSS 모델을 OMP에서 사용하는 확장입니다. Google 서버가 보는 클라이언트 지문을 실제 `agy` CLI와 맞추기 위해 네트워크 요청과 프롬프트의 다음 부분을 모킹합니다.

## 요구 사항

- Bun과 OMP.
- Go. 첫 요청 때 Go 사이드카를 자동으로 빌드하고 캐시합니다. 선택한 agy의 Go 빌드 버전과 일치하는 캐시 툴체인을 우선 사용하고, 없으면 Go 1.27.5와 `GOEXPERIMENT=boringcrypto`로 빌드합니다. `go` 명령이 `PATH`나 기본 설치 위치에 있어야 합니다.
- Python 3. `agy` 바이너리에서 TLS ClientHello 프로필을 정적으로 추출할 때 사용합니다.
- 읽을 수 있는 `agy` 바이너리. `PI_AGY_PATH`를 지정하면 그 파일만 사용하고, 지정하지 않으면 `PATH`, 일반 설치 위치, `~/.omp/antigravity-cli/bin/<version>/agy` 순서로 찾습니다.
- Linux에서는 `gcc` 또는 `clang`. Linux는 `CGO_ENABLED=1`, macOS와 Windows는 `CGO_ENABLED=0`으로 빌드합니다.

## 설치와 사용

저장소 디렉터리에서 실행합니다.

```sh
bun install
omp install .
```

OMP를 다시 시작하고 `/login`에서 Google Antigravity에 로그인한 뒤 모델을 선택합니다. `/usage`를 열고 Enter를 누르면 계정별 쿼터를 봅니다. 터미널에서는 `omp usage --provider google-antigravity`를 실행합니다.

## 클라이언트 신원 모킹

- User-Agent는 선택한 `agy` 바이너리에서 버전과 changelist를 읽어 `antigravity/cli/<version> (aidev_client; os_type=<os>; arch=<arch>; cl=<changelist>; auth_method=consumer)` 형식으로 만듭니다.
- 바이너리에서 버전과 changelist를 찾지 못하면 `1.6.0`과 `1046865824`를 사용합니다.
- User-Agent에 telemetry 속성을 붙이지 않습니다.
- 모든 CCPA와 AICode 요청에 `X-Aicode-Account-Track: consumer`를 넣습니다.
- 생성 요청에는 모델 헤더나 호출 헤더의 `X-Goog-Request-Reason`과 `X-Goog-User-Project`만 선택적으로 넘깁니다. `X-Aicode-Account-Track`과 인증 헤더는 호출자가 바꾸지 못합니다.
- `Accept`, `X-Goog-Api-Client`, `X-Client-Data` 헤더는 보내지 않습니다.

## HTTP와 TLS 모킹

모든 업스트림 요청은 Go 사이드카가 처리합니다.

| 요청 | HTTP | ALPN | User-Agent |
| --- | --- | --- | --- |
| CCPA 제어, 모델 조회, 생성 | HTTP/1.1 | `http/1.1` | CLI User-Agent |
| AICode `fetchConfig` | HTTP/1.1 | `http/1.1` | CLI User-Agent |
| OAuth 토큰 교환, 갱신, `userinfo` | HTTP/1.1 | `http/1.1` | `Go-http-client/1.1` |
| `play.googleapis.com/log` | HTTP/2 | `h2,http/1.1` | `Go-http-client/2.0` |

TLS ClientHello는 선택한 `agy` 바이너리에서 정적으로 추출합니다. cipher 목록, key exchange group, key share, signature algorithm, TLS version, extension 순서, ECH GREASE, ALPN 목록을 맞춥니다. 추출기는 Mach-O thin, ELF64, PE32+의 arm64와 amd64를 지원합니다. `agy` 바이너리가 바뀌면 프로필을 다시 추출하고, 빌드 입력이 바뀌면 사이드카를 다시 빌드합니다.

압축 응답은 상태 코드와 헤더를 먼저 전달한 뒤 본문을 풉니다. 압축을 푼 응답에서는 `Content-Encoding`과 `Content-Length`를 전달하지 않습니다.

## 제어 요청 모킹

프로젝트와 모델이 있는 계정은 액세스 토큰마다 다음 요청을 한 번 보냅니다.

1. `POST /v1internal:loadCodeAssist`, 본문 `{"metadata":{"ideType":"ANTIGRAVITY"}}`.
2. `POST /v1internal:fetchAdminControls`, 본문 `{"project":"<project>"}`.
3. `POST /v1internal:fetchUserInfo`, 본문 `{"project":"<project>"}`.
4. `POST /v1internal:retrieveUserQuotaSummary`, 본문 `{"project":"<project>"}`.
5. `POST /v1internal:listExperiments`, 본문 `{"project":"<project>"}`.
6. `GET https://aicode.googleapis.com/v1alpha:fetchConfig`를 두 번 보냅니다.

생성 전에는 선택한 생성 엔드포인트로 `POST /v1internal:writeTrajectoryAcls`를 보냅니다. 본문은 `{"trajectoryId":"<trajectory-id>"}`이고, 토큰, 엔드포인트, trajectory가 같으면 진행 중인 요청과 성공 결과를 공유합니다. 실패하면 다음 생성 때 다시 시도합니다.

## CCPA 생성 요청 모킹

- 요청 envelope는 `requestType: "agent"`, `userAgent: "antigravity"`, 고정 `sessionId`, `requestId: "agent/<cascade>/<timestamp>/<trajectory>/<step>"`를 사용합니다.
- OMP 세션 ID는 외부로 그대로 나가지 않습니다. 영속 설치 salt로 UUIDv4 형태의 `cascade_id`/`root_cascade_id`를 결정적으로 만들고 같은 값을 `requestId`, `labels`, 텔레메트리에 사용합니다.
- `labels`에 `cascade_id`, `root_cascade_id`, `trajectory_id`, `request_id`, `last_step_index`, `model_enum`, `used_claude`, `used_claude_conservative`, `used_non_gemini_model`을 채웁니다.
- 함수 선언은 항상 typed schema로 보냅니다. `toolConfig`는 명시한 경우에만 넣고 Gemini 계열 `auto`는 `VALIDATED`, 그 밖의 `auto`는 `AUTO`, `required`는 `ANY`, `none`은 `NONE`, 이름 지정은 `ANY`와 `allowedFunctionNames`를 사용합니다.
- `maxOutputTokens`와 `thinkingConfig`는 계정 모델 roster 값을 사용합니다. thinking level은 대문자 CCPA enum으로 보냅니다.
- continuation token이 있으면 다음 구간에 `request.continuationToken`을 넣고 바깥 `requestId`를 새 UUID로 만듭니다. 같은 계정과 프로젝트의 다음 호출은 이전 `responseId`를 `labels.last_execution_id`로 넘깁니다. 계정이나 프로젝트가 바뀌면 새 trajectory를 시작합니다.
- 모델 목록은 토큰, 프로젝트, 엔드포인트별로 구분합니다. 토큰 만료 시각이 있으면 그 시각에 모델 목록과 제어 상태, 압축 설정을 정리합니다.
- 생성 요청의 HTTP 400·413 진단 파일에는 모델과 상태 코드 등 메타데이터만 저장합니다. 파일 권한은 `0600`입니다.
- 응답 SSE는 `response` 래퍼를 풀어 스트리밍하고 usage를 누적합니다.

## 툴 이름 모킹

서버로 나가는 툴 이름을 네이티브 이름으로 바꿉니다.

| OMP 툴 | 서버 툴 |
| --- | --- |
| `read` | `read_file` |
| `bash` | `run_command` |
| `eval` | `run_workflow` |
| `todo` | `update_steps` |
| `write` | `write_file` |
| `edit` | `edit_file` |
| `task` | `invoke_subagent` |
| `web_search` | `search_web` |
| `ask` | `ask_question` |
| `grep` | `grep_search` |
| `glob` | `find_by_name` |

툴당 선언은 하나만 보냅니다. 이름만 바꾸고 인자와 스키마는 OMP 형식을 유지합니다. 예를 들어 `read_file`은 `{"path":"./README.md:1-10"}`을 받습니다. 정규식 검색, 파일 선택자, URI와 인자 검증은 OMP가 처리합니다. 이미 사용 중인 이름과 충돌하면 원래 이름을 유지합니다. `edit`이 없을 때만 `apply_patch`가 `edit_file`을 사용합니다.

코드 모드에서도 같은 이름을 씁니다. 예를 들어 JS에서는 `await tool.read_file({path: "README.md", i: "Reading project overview"})`, Python에서는 `await tool["read_file"]({"path": "README.md", "i": "Reading project overview"})`을 호출합니다. 확장은 실행 전에 별칭을 OMP 이름으로 되돌립니다.

## 시스템 프롬프트 모킹

- OMP가 만든 기본 프롬프트 앞에 다음 `agy` identity 블록을 붙입니다.

```text
<identity>
You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team.
You are working with a USER to solve their task.
The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.
</identity>
```

- 호스트 프롬프트의 `# Tool Inventory`는 최종 `functionDeclarations` 기준으로 다시 씁니다.
- 호스트 역할과 프리셋 표지만 바꿉니다. 명령어, 파일 경로, URI, 스킬 설명은 그대로 둡니다.
- 스킬 목록에서 별칭을 만든 경우에만 `read`의 `skill://antigravity-...`를 `skill://omp-...`로 되돌립니다. 기존 이름과 충돌하면 별칭을 만들지 않습니다.
- 코드모드 안내는 최종 `functionDeclarations`와 `toolConfig`를 기준으로 `<antigravity-code-mode>` 별도 파트에 만듭니다. `eval` 스키마가 JS 또는 Python을 지원하고 호출이 허용될 때만 붙입니다.

## 텔레메트리 모킹

- `https://play.googleapis.com/log`로 HTTP/2 POST를 보냅니다. `Content-Type`은 `application/octet-stream`입니다. 생성 배치는 성공한 요청에만 보냅니다. 전송 준비나 업로드 실패는 생성 결과에 영향을 주지 않습니다.
- `agy` 1.5.32 캡처의 startup 25개와 generation 20개 템플릿에서 현재 실행과 연결할 수 없는 캡처 전용 이벤트를 제외하고 startup 14개와 generation 17개를 보냅니다. 전송 껍데기의 `clientInfo`, `logSource`, `requestTime`은 매번 새로 만듭니다.
- 계정 프로필별 설치 ID(`machineId`, `installation_id`, `antigravity_ide_installation_id`)는 영속 저장해 재사용합니다. `cascade_id`, `trajectory_id`, `request_id`, `responseId`, `sessionId`, 실제 모델명·enum, tier/region, 지연 시간을 실행 컨텍스트에서 주입합니다. 캡처의 고정 `responseId`, 32자리 hex, 플레이스홀더 UUID, 모델 플레이스홀더는 제거합니다.
- 이벤트의 epoch 타임스탬프는 현재 시각 기준으로 이동하고, 계정 런타임별 직렬 큐로 startup 뒤 generation 순서를 유지합니다. 종료·토큰 만료 시 대기 중인 전송을 취소합니다.
- 이벤트 배치는 `logSource 2747`, Bearer 인증, 중첩 `clientInfo`를 사용합니다.
- 배치 전송에 성공하면 `logSource 2992` 업로드 보고서를 인증 헤더 없이 보냅니다. 보고서의 필드 20에는 압축 전 배치 크기, 필드 21에는 브리지가 실제 전송한 바이트 수를 기록합니다.
- 캡처한 1.5.32 환경에서는 1024바이트 이상인 이벤트 배치를 gzip으로 압축하고 145바이트 보고서는 압축하지 않았습니다. 현재 기준은 아래 요청 압축 모킹 규칙을 따릅니다.

## 요청 압축 모킹

생성 요청과 텔레메트리 배치의 gzip 기준은 다음 순서로 정합니다.

1. `AGY_GZIP_REQUEST_MIN_BYTES`에 양의 정수가 있으면 그 값을 씁니다.
2. 아니면 두 `fetchConfig` 응답에서 처음 나온 유효한 `gzip-request-min-bytes` 값을 씁니다.
3. 둘 다 없으면 `listExperiments`의 같은 플래그를 씁니다.

기준 이상이고 충분히 줄어드는 본문만 gzip으로 압축합니다. 압축한 요청이 리다이렉트 없이 HTTP 415를 받으면 원본 본문으로 한 번 재시도하고, 사이드카를 종료할 때까지 해당 호스트의 압축을 끕니다.

## OAuth 모킹

- Google OAuth 엔드포인트와 `redirect_uri=http://localhost:<port>`, PKCE S256, consumer scope 순서, `prompt=consent`를 사용합니다.
- 토큰 교환과 갱신은 HTTP/1.1과 `Go-http-client/1.1`로 보냅니다.
- `GET https://www.googleapis.com/oauth2/v2/userinfo`도 HTTP/1.1과 `Go-http-client/1.1`로 보냅니다.

## 검증

```sh
bun run check
bun run lint
bun test
cd native-http && go test ./...
```

TLS 프로필 추출과 Go 빌드만 따로 확인하려면 `bun run build:go`를 실행합니다. 플랫폼 바이너리 비교는 `AGY_PLATFORM_BINARIES=/tmp/agy-platforms bun test native-platform.test.ts`로 실행합니다.
