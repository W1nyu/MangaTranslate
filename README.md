# 말풍선 번역 레이어

웹툰 페이지의 보이는 화면을 읽어, 말풍선 위에 한국어 번역을 겹쳐 보여 주는 Chrome/Edge 확장 프로그램입니다. 글자 인식은 내 PC의 로컬 서버가 하고, 번역은 본인의 DeepL 또는 Azure Translator 키로 합니다. 화면 이미지는 PC 밖으로 나가지 않고, 인식한 글자만 번역 서비스로 보냅니다.

설치용 묶음은 [Releases](https://github.com/W1nyu/MangaTranslate/releases)에 있습니다. `manga-translate-…-windows.zip`을 받아 안에 든 `INSTALL.md`를 따라 하세요. 아래는 이 저장소에서 바로 쓰는 방법입니다.

## 설치

Windows, Python 3.10 또는 3.11(64비트), Node.js 22.18 이상이 필요합니다.

**1. 로컬 서버**

저장소 폴더에서 실행합니다. 필요한 패키지와 영어 인식 모델을 내려받습니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\local-server\scripts\bootstrap.ps1
```

Python을 찾지 못하면 뒤에 `-PythonPath 'python.exe 전체 경로'`를 붙입니다.

**2. 번역 키**

```powershell
if (-not (Test-Path .\local-server\.env)) { Copy-Item .\local-server\.env.example .\local-server\.env }
```

```powershell
notepad .\local-server\.env
```

둘 중 하나만 넣어도 됩니다. 키는 이 파일에만 두고 다른 곳에 붙여 넣지 마세요.

| 서비스 | 넣을 값 | 어디서 |
| --- | --- | --- |
| DeepL API Free | `DEEPL_AUTH_KEY` | DeepL 계정의 [API Keys](https://developers.deepl.com/docs/getting-started/auth). 보통 `:fx`로 끝납니다 |
| Azure Translator F0 | `AZURE_TRANSLATOR_KEY`, `AZURE_TRANSLATOR_REGION` | Translator 리소스의 [Keys and Endpoint](https://learn.microsoft.com/azure/ai-services/translator/text-translation/quickstart/rest-api) |

**3. 확장 프로그램**

```powershell
npm ci
```

```powershell
npm run build
```

`chrome://extensions`에서 **개발자 모드**를 켜고 **압축해제된 확장 프로그램을 로드합니다**를 눌러 이 저장소의 `extension` 폴더를 고릅니다. 이 폴더를 옮기면 Chrome이 다른 확장으로 여겨 설정과 사전이 사라집니다.

## 사용

서버를 켜고, 번역하는 동안 창을 열어 둡니다. 끌 때는 `Ctrl+C`를 누릅니다. `.env`를 고쳤다면 다시 켜야 적용됩니다.

```powershell
.\local-server\.venv\Scripts\python.exe .\local-server\scripts\run_server.py
```

1. 웹툰 페이지에서 확장 아이콘을 누르고 **번역 시작**을 누릅니다.
2. 번역할 영역을 드래그하거나 **전체 화면**을 고릅니다.
3. 스크롤하며 읽습니다. 스크롤을 멈추면 새로 나온 말풍선을 번역합니다.

페이지를 새로고침하거나 다른 회차로 옮기면 다시 시작해야 합니다.

- 말풍선이 화면에 다 보일 때만 번역합니다. 반쯤 걸친 말풍선은 조금 더 스크롤하면 번역됩니다. 효과음은 번역하지 않습니다. 간판은 번역될 때가 있습니다.
- 이미 읽은 곳으로 돌아가면 기억해 둔 번역을 바로 보여 줍니다. 탭을 닫으면 사라집니다.
- **원문**은 번역을 숨깁니다. 숨긴 동안 말풍선에 마우스를 올리면 그 번역만 보입니다.
- **제외**를 누르고 잘못된 번역을 클릭하면 이번 회차에서 숨깁니다.
- **다시 읽기**는 지금 화면을 다시 읽습니다.

### 고유명사 사전

설정에서 `SEOUL → 세울`처럼 등록하면 항상 그 표기로 번역합니다. 조사는 문장에 맞게 붙습니다.

### 무료 한도가 끝나면

기본은 번역이 멈추는 것입니다. 유료 API로 이어서 읽으려면 `.env`에 `DEEPL_PRO_AUTH_KEY` 또는 `AZURE_TRANSLATOR_PAID_KEY`와 `AZURE_TRANSLATOR_PAID_REGION`을 넣고, 설정의 **무료 한도가 끝나면**에서 **유료 API로 계속 번역**을 켭니다.

유료 API는 무료 엔진이 모두 실패한 뒤에만 쓰고, 쓰는 동안 화면에 `유료 사용 중`이 보입니다. 한 달에 50만 자까지만 쓰며 `PAID_MONTHLY_CHAR_LIMIT`으로 바꿀 수 있습니다. 실제 청구액은 각 서비스에서 확인하세요.

## 문제가 생기면

- **로컬 서버를 켜 주세요**: 서버 창이 열려 있는지 봅니다. 업데이트한 뒤라면 설정의 **로컬 서버**에 나오는 버전이 새 버전인지 보고, 아니면 서버를 다시 켭니다.
- **번역이 안 붙음**: 확장을 새로고침했다면 웹툰 탭도 새로고침해야 합니다. 캡처를 막은 페이지에서는 쓸 수 없습니다.
- **느림**: 화면 위 도구 막대의 상태 문구에 마우스를 올리면 단계별 시간이 보입니다.

만화체나 작은 글씨는 잘못 읽을 수 있습니다. 웹툰 서비스의 약관과 저작권을 지켜 개인 열람 범위에서 쓰세요.

## 개발

| 명령 | 하는 일 |
| --- | --- |
| `npm run watch` | 고칠 때마다 확장을 다시 빌드 |
| `npm run check`, `npm test` | 타입 검사, 확장 테스트 |
| `npm run e2e` | 실제 Chrome에서 확장 확인 |
| `python -m unittest discover -s tests` (`local-server`에서) | 서버 테스트 |
| `python scripts/package_release.py` | 배포 ZIP 만들기 |

`local-server/scripts/bench_samples.py`는 `samples/`에 넣은 실제 화면으로 버전별 인식 결과와 시간을 비교합니다. `samples/`는 Git과 배포본에 들어가지 않습니다.
