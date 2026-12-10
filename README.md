# antigravity-omp

Google Antigravity를 OMP에서 사용하는 확장입니다. 계정에서 제공되는 Gemini, Claude, GPT-OSS 모델을 사용합니다.

Bun과 OMP가 필요합니다. 이 저장소 디렉터리에서 실행합니다.

```sh
bun install
omp install .
```

OMP를 다시 시작하고 `/login`에서 Google Antigravity에 로그인한 뒤 모델을 선택합니다.

`/usage`를 열고 Enter를 누르면 로그인한 Antigravity 계정별 쿼터와 다음 초기화까지 남은 시간을 볼 수 있습니다. 터미널에서는 `omp usage --provider google-antigravity`를 실행합니다.

규약과 제한은 [AGY-PROTOCOL.md](AGY-PROTOCOL.md)를 참고하세요.
