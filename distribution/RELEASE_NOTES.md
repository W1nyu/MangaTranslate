다른 PC에 설치할 수 있는 Chrome/Edge 확장 프로그램 + Windows 로컬 서버 배포본입니다.

## 0.8.1 변경 사항

- 말풍선 바로 옆에 큰 간판 글자가 있으면 대사와 한 덩어리로 묶여 번역이 말풍선 밖으로 밀리던 문제를 고쳤습니다. 이제 바탕색이 뚜렷하게 다른 줄은 묶지 않습니다. 대사와 분리된 간판은 간판 자리에 따로 번역되어 보일 수 있습니다.
- 설치 스크립트의 한글 안내가 Windows PowerShell 5.1에서 깨지던 문제를 고쳤습니다.

0.8.0에서 바뀐 말풍선 덮기, 인식, 화면 디자인은 [0.8.0 릴리스](https://github.com/W1nyu/MangaTranslate/releases/tag/v0.8.0-distribution)에 있습니다.

**업데이트하는 경우**: 새 폴더에 압축을 풀고 기존 `.env`를 옮긴 뒤 INSTALL.md의 설치를 다시 실행하세요. Chrome에서 새 `extension` 폴더를 로드하고, 설정의 **로컬 서버**에 `연결됨, 0.8.1`이 나오는지 확인하세요.

## 다운로드 및 설치

1. 아래 Assets에서 **manga-translate-0.8.1-windows.zip**을 받아 압축을 풉니다.
2. 안에 든 **INSTALL.md**를 따라 설치합니다. Python 3.10 또는 3.11과 본인의 DeepL 또는 Azure 키가 필요합니다.

- `manga-translate-0.8.1-windows.zip`: 확장 프로그램, 로컬 서버, 설치·실행 스크립트, 안내.
- `manga-translate-0.8.1-extension.zip`: 확장 프로그램만. 로컬 서버가 따로 필요합니다.
- `SHA256SUMS.txt`: 파일 검증값.

API 키, 개인 설정, 사용량 기록은 들어 있지 않습니다. 유료 API 전환은 기본으로 꺼져 있습니다. Chrome 웹 스토어 등록본이 아니라 개발자 모드로 직접 설치하는 배포본입니다. GitHub가 자동으로 붙이는 Source code 파일에는 빌드한 확장이 없습니다.
