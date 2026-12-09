# Chromium 게이트웨이 릴리스 노트

Aside 외에 설치된 Chrome, Edge, Brave, Chromium을 OpenAI 호환 게이트웨이에서 선택할 수 있습니다. `provider build-browser`로 Go 게이트웨이를 다시 빌드하세요. 브라우저 종류(`--browser`), 실행 파일(`--browser-bin`), 전용 디렉터리(`--browser-profile-dir`), 창/헤드리스(`--headed`, `--headless`)를 선택할 수 있습니다. [환경 변수와 OS별 설정 예](../README.md#aside-없이-chromeedgebravechromium으로-실행)를 참고하세요.

1. `bun run provider login --browser chrome`으로 전용 창을 열고 사용할 계정 하나에 **직접 한 번 로그인**한 뒤 그 브라우저를 완전히 종료합니다. 같은 디렉터리와 실행 파일을 계속 사용하세요. 평소 브라우저의 프로필·열린 창에 연결하거나 쿠키를 가져오는 기능은 없습니다.
2. `GEMINATION_GOOGLE_ACCOUNT`와 `GEMINATION_PROVIDER_API_KEY`를 설정하고 `bun run provider serve --browser chrome`을 실행합니다. 기존 Aside와 기본 외부 게이트웨이 선택 방법은 그대로입니다. 계정 및 전송 직전 확인, 응답과 대화 연결, 모드 복원은 같은 페이지 프로그램을 사용합니다.
3. 헤드리스는 직접 로그인한 뒤에만 시도하세요. `/sorry/`·CAPTCHA는 네트워크 쿨다운(`google_sorry_cooldown`)이며, 로그인·추가 확인은 `browser_login_required`입니다. 차단 화면을 조작하거나 UA를 바꾸지 않고 멈춥니다. 같은 요청을 다른 계정이나 창 모드로 자동 재전송하지 않습니다.
4. 전용 프로필은 처음 사용할 때 본인만 열 수 있게 권한을 바꿉니다(macOS는 물려받은 ACL도 지웁니다). Windows는 Gemination이 처음부터 본인 전용으로 만든 폴더만 쓰고 이미 있는 빈 폴더는 받지 않습니다. 다른 사용자 소유의 폴더나 상위 폴더(Windows는 폴더 안 모든 하위 항목과 링크까지), 그리고 나중에 다른 사용자가 열 수 있게 바뀐 프로필은 거부합니다. 다른 사용자가 바꿀 수 있는 상위 폴더 아래의 프로필과, macOS에서 소유권을 무시하는 볼륨의 프로필도 거부합니다. 없는 상위 폴더는 Windows에서는 프로필과 같은 권한으로, macOS에서는 물려받은 ACL 없이 만듭니다. 혼자 쓰는 Mac만을 위한 `GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION=1`(기본 꺼짐)은 이 두 위치 확인을 건너뛰고, 켜져 있으면 실행할 때마다 경고합니다. 요청마다 브라우저를 열기 전에 다시 확인하고, 요청 중에 거부되면 아무것도 보내지 않고 `503 browser_profile_refused`로 답합니다. 이때는 권한을 되돌리지 말고 새 디렉터리를 쓰세요. MCP 파일 도구, Studio 파일 보기, `git_inspect`와 Studio Git 보기는 Gemination이 표시한 전용 프로필을 위치와 관계없이 열거나 보여 주지 않고, 표시 파일이나 `Local State`가 Git에 남은 지운 프로필도 보여 주지 않습니다. 셸 도구, 클라이언트 자체 도구, 그리고 Gemination 체크아웃 코드를 바꿀 수 있는 쓰기 도구는 이 보호를 거치지 않습니다. 대책은 [README](../README.md#aside-없이-chromeedgebravechromium으로-실행)의 조건(`--read-only --no-shell`, 체크아웃 위치 등)을 따르세요.
5. Windows에서는 Windows가 실제로 여는 폴더를 기준으로 위치를 확인합니다. `subst` 드라이브 문자나 정션을 거치는 경로는 그 실제 폴더와 상위 폴더를 확인하고 브라우저에도 그 경로를 넘깁니다. 네트워크 폴더(UNC 경로, 네트워크 드라이브 문자)와 없는 드라이브는 거부합니다. Windows가 재분석 지점으로 표시한 상위 폴더(링크, 볼륨을 연결한 폴더, OneDrive 같은 클라우드 동기화 폴더 등)도 거부하고, Windows가 경로를 알려 주지 않는 볼륨(일부 RAM 디스크·가상 디스크)은 이유를 알리고 거부합니다.

## ego lite (macOS·Windows)

`--browser ego-lite`는 `ego-browser` 도우미가 아닌 설치된 앱 본체를 같은 전용 CDP 드라이버로 실행합니다. [Windows 앱 본체의 CDP 응답 기록](https://github.com/citrolabs/ego-lite/issues/826#issuecomment-7404643812)은 제품 선택의 근거입니다. Gemination은 해당 사례처럼 TCP 포트를 열거나 일상용 프로필에 연결하지 않습니다. 첫 창에서 Chrome 데이터 이전을 거절하고 전용 프로필에 한 번 로그인하세요. 준비하지 않은 폴더로 `serve`를 시작하면 앱을 열지 않고 중단합니다. [공식 배포 대상](https://github.com/citrolabs/ego-lite#quick-start)에 Linux는 없습니다.

실제 설치한 제품으로 Google에 보내지 않는 로컬 회귀 시험을 실행하려면 `GEMINATION_TEST_BROWSERS=ego-lite bun test tests/chromium-driver.test.ts`를 사용하세요. Windows PowerShell에서는 `$env:GEMINATION_TEST_BROWSERS = 'ego-lite'`로 지정합니다. 외장 설치는 `GEMINATION_TEST_BROWSER_BIN`에 앱 본체의 절대 경로를 추가하고, 창 방식은 `GEMINATION_TEST_HEADED=1`을 추가합니다. 제품을 찾지 못하면 시험은 실패합니다. 설정·프로필 보호 시험이나 일반 Chrome의 통과는 ego lite 실기 통과를 뜻하지 않습니다. 이 초안에서 macOS·Windows ego lite의 실기 결과는 아직 확인되지 않았습니다.

## Firefox·Safari 조사 결과 (지원 대상 아님)

- **Firefox:** [Firefox 141에서 실험 CDP 구현을 제거](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/141#webdriver_conformance_webdriver_bidi_marionette)했습니다. [WebDriver BiDi](https://firefox-source-docs.mozilla.org/remote/)와 [전용 프로필을 복사하지 않고 사용하는 `--profile`](https://firefox-source-docs.mozilla.org/testing/geckodriver/Profiles.html)이 있어 별도 구현 후보입니다. 그러나 BiDi에서 이벤트를 받는 것만으로는 실제 전송 문서의 `navigate` 이벤트 순서나 에디터 바인딩이 보존된다는 증명이 아닙니다. 계정·다중행 전송·복구를 Firefox로 시험하지 않았으므로 동등 지원을 약속하지 않습니다.
- **Safari:** [Apple/WebKit의 자동화 창](https://webkit.org/blog/6900/webdriver-support-in-safari-10/#safari-exclusive-safeguards)은 평소 창과 저장소를 공유하지 않으며 자동화 세션을 새로 시작하면 이전 쿠키·로컬 저장소를 사용할 수 없습니다. 따라서 `safaridriver`로는 **사람이 한 번 로그인한 전용 프로필을 다음 요청에서도 재사용**하는 계약을 충족하지 못합니다. 3개 데스크톱 OS의 창/헤드리스 지원도 확인하지 못했습니다. Safari 프로필 목록 표시는 모델 게이트웨이 지원을 뜻하지 않습니다.
