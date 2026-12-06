# Chromium 게이트웨이 릴리스 노트

Aside 외에 설치된 Chrome, Edge, Brave, Chromium을 OpenAI 호환 게이트웨이에서 선택할 수 있습니다. `provider build-browser`로 Go 게이트웨이를 다시 빌드하세요. 브라우저 종류(`--browser`), 실행 파일(`--browser-bin`), 전용 디렉터리(`--browser-profile-dir`), 창/헤드리스(`--headed`, `--headless`)를 선택할 수 있습니다. [환경 변수와 OS별 설정 예](../README.md#aside-없이-chromeedgebravechromium으로-실행)를 참고하세요.

1. `bun run provider login --browser chrome`으로 전용 창을 열고 사용할 계정 하나에 **직접 한 번 로그인**한 뒤 그 브라우저를 완전히 종료합니다. 같은 디렉터리와 실행 파일을 계속 사용하세요. 평소 브라우저의 프로필·열린 창에 연결하거나 쿠키를 가져오는 기능은 없습니다.
2. `GEMINATION_GOOGLE_ACCOUNT`와 `GEMINATION_PROVIDER_API_KEY`를 설정하고 `bun run provider serve --browser chrome`을 실행합니다. 기존 Aside와 기본 외부 게이트웨이 선택 방법은 그대로입니다. 계정 및 전송 직전 확인, 응답과 대화 연결, 모드 복원은 같은 페이지 프로그램을 사용합니다.
3. 헤드리스는 직접 로그인한 뒤에만 시도하세요. `/sorry/`·CAPTCHA는 네트워크 쿨다운(`google_sorry_cooldown`)이며, 로그인·추가 확인은 `browser_login_required`입니다. 차단 화면을 조작하거나 UA를 바꾸지 않고 멈춥니다. 같은 요청을 다른 계정이나 창 모드로 자동 재전송하지 않습니다.

## ego lite 설치 시 주의

ego lite는 [macOS·Windows용 별도 브라우저](https://github.com/citrolabs/ego-lite#quick-start)입니다. Linux용 앱은 없습니다. 전용 프로필은 Chrome 데이터를 이전하지 않고 시작해야 합니다. [공식 `ego-browser` 문서](https://github.com/citrolabs/ego-lite/blob/main/docs/native-bindings-api.md)의 CDP 지원은 실행 중인 앱의 작업 공간을 대상으로 합니다. 이것만으로 Gemination이 새 전용 프로필로 실행한 프로세스의 비공개 CDP 파이프가 동작한다고 볼 수는 없습니다.

## Firefox·Safari 조사 결과 (지원 대상 아님)

- **Firefox:** [Firefox 141에서 실험 CDP 구현을 제거](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/141#webdriver_conformance_webdriver_bidi_marionette)했습니다. [WebDriver BiDi](https://firefox-source-docs.mozilla.org/remote/)와 [전용 프로필을 복사하지 않고 사용하는 `--profile`](https://firefox-source-docs.mozilla.org/testing/geckodriver/Profiles.html)이 있어 별도 구현 후보입니다. 그러나 BiDi에서 이벤트를 받는 것만으로는 실제 전송 문서의 `navigate` 이벤트 순서나 에디터 바인딩이 보존된다는 증명이 아닙니다. 계정·다중행 전송·복구를 Firefox로 시험하지 않았으므로 동등 지원을 약속하지 않습니다.
- **Safari:** [Apple/WebKit의 자동화 창](https://webkit.org/blog/6900/webdriver-support-in-safari-10/#safari-exclusive-safeguards)은 평소 창과 저장소를 공유하지 않으며 자동화 세션을 새로 시작하면 이전 쿠키·로컬 저장소를 사용할 수 없습니다. 따라서 `safaridriver`로는 **사람이 한 번 로그인한 전용 프로필을 다음 요청에서도 재사용**하는 계약을 충족하지 못합니다. 3개 데스크톱 OS의 창/헤드리스 지원도 확인하지 못했습니다. Safari 프로필 목록 표시는 모델 게이트웨이 지원을 뜻하지 않습니다.
