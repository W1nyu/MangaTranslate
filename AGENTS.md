# 작업 규칙

영어 웹툰 페이지를 읽어 말풍선 위에 한국어 번역을 그리는 Chrome/Edge 확장(`extension/`)과, 글자 인식을 맡는 로컬 서버(`local-server/`)다. 설치와 사용법은 `README.md`, 0.8.0에서 정한 방향과 범위는 `docs/intent/reader-renewal.md`에 있다.

## 지켜야 할 것

- **화면 이미지는 PC 밖으로 나가지 않는다.** DeepL과 Azure에는 텍스트만 보낸다. 서버는 `127.0.0.1`에만 열고, 확장은 `127.0.0.1`과 `localhost`가 아닌 서버 주소를 거부한다.
- **유료 API는 네 조건을 모두 지킨다.** 사용자가 설정에서 켰을 때만, 무료 엔진이 모두 실패한 뒤에만, 월 한도 안에서만(`MeteredPaidProvider`) 부르고, 쓰는 동안 화면에 `유료 사용 중`을 보인다. 유료 엔진은 사용자가 고르는 엔진 목록에 넣지 않는다.
- **시작은 사용자가 한다.** 팝업에서 시작하고 번역할 영역을 고른다. 자동 시작을 넣지 않고, 권한은 `activeTab`과 로컬 서버로 한정한다.
- **읽은 내용은 디스크에 남기지 않는다.** 번역 기억과 로그는 탭 세션에, 번역 캐시는 서버 메모리에 회차 단위로만 둔다.
- `local-server/.env`와 `.paid-usage.json`은 출력하거나 커밋하거나 지우지 않는다. `samples/`는 Git과 배포본에 넣지 않는다.
- 번역 엔진은 DeepL과 Azure만 쓴다. LLM 번역은 하지 않는다.

## 처리 순서

확장이 화면을 캡처해 서버로 보내면, 서버가 글자 인식(`ocr/`) → 언어 필터와 묶기 → 말풍선 판정(`bubble.py`) → 번역(`translation/`)과 글자 지우기 분석(`lettering.py`)을 거쳐 영역별 번역을 돌려준다. 확장은 그 결과를 저장소에 합치고 화면에 그린다.

## 고치기 전에 알아 둘 것

**서버**

- 인식은 한 번에 하나, 번역은 셋까지 처리한다. 인식이 겹치면 429를 주고 확장은 잠시 뒤 다시 읽는다.
- 말풍선 판정이 애매하면 남긴다. 버리는 규칙을 더 세게 하려면 회귀 테스트를 함께 넣는다.
- 잘린 말풍선은 번역하지 않고 위치만 `incompleteRegions`로 돌려준다. 확장은 그 구간을 읽은 곳으로 표시하면 안 된다(`trimBandForClipped`). 표시하면 그 말풍선은 영영 번역되지 않는다.
- 겹친 글자 정리는 서버의 `ocr/duplicates.py`와 확장의 `region-merge.ts`에 같은 규칙으로 있다. 한쪽만 고치지 않는다.
- DeepL 문맥에는 앞선 말풍선의 원문과 번역을 함께 넣는다. 말투와 이름 표기를 맞추는 것은 이 번역문이다. `formality`, 추가 지침, 대문자를 문장형으로 바꾸는 방법은 효과가 없거나 말투를 망쳤다.

**확장**

- 화면에 보이는 것은 마지막 응답이 아니라 회차별 저장소(`region-store.ts`)다. 다시 읽은 말풍선은 제자리에서 갱신되고, 화면 밖 번역은 DOM에서 빠졌다가 서버 호출 없이 돌아온다.
- 번역은 바로 밑 그림에 비율로 고정한다(`anchors.ts`). 고정한 그림을 찾지 못하면 그리지 않는다. 틀린 자리에 그리는 것보다 낫다.
- 이미 읽은 구간(`coverage.ts`)은 다시 캡처하지 않고, 새로 나온 띠만 읽는다. 레이아웃이 움직일 수 있는 일이 생기면 이 기록을 버린다.
- 캡처 전에는 `overlay.presented()`를 기다린다. `requestAnimationFrame`만 세면 큰 그림을 그리는 동안 우리 도구 막대가 함께 찍힌다.
- 캡처 이미지의 픽셀은 CSS 픽셀과 다르다. 응답의 `captureRegion`과 이미지 크기로 환산한다.
- 좌표 계산과 병합 규칙은 DOM 없이 테스트할 수 있게 `src/shared/`에 둔다.

**화면 디자인**

- 흰 바탕, Pretendard, 넉넉한 간격, 파란 강조색 하나. 카드, 로고, 대문자 머리말, 설명 문구를 넣지 않고 그림자는 떠 있는 것에만 쓴다. 토큰은 `theme.css`와 `content.css` 두 곳에 있으니 함께 고친다.

## 확인

```powershell
npm run check; npm test; npm run e2e
```

```powershell
Set-Location local-server; .\.venv\Scripts\python.exe -m unittest discover -s tests
```

- `local-server/app/models.py`를 고치면 `scripts/export_api_types.py`로 확장 쪽 타입을 다시 만든다.
- 인식, 덮기, 속도를 고치면 `scripts/bench_samples.py`로 실제 화면에서 전후를 잰다. `--translate`는 DeepL 무료 한도를 쓰므로 꼭 필요할 때만 붙인다.
- 새 파일을 배포본에 넣으려면 `scripts/package_release.py`의 목록에 추가한다.
- 버전은 `extension/manifest.json`(두 곳), `local-server/app/main.py`, `package.json`, `package-lock.json`을 함께 올린다.
- 푸시와 릴리스는 사용자에게 먼저 묻는다.

## 남은 일

- 실제 웹툰 사이트와 새 PC 설치에서 0.8.0을 확인하지 않았다.
- `local-server/scripts/bootstrap.ps1`에 BOM이 없어 Windows PowerShell 5.1에서 한글 안내가 깨진다.
- 글자에서 260px 넘게 이어지는 큰 말풍선은 경계를 찾지 못한다(`MAX_EXPAND_PX`).
- 새로 나온 띠보다 큰 말풍선은 전체 화면을 다시 읽을 때까지 잘린 것으로 남을 수 있다.
- 페이지 안에서 따로 스크롤되는 뷰어에서는, 그림에 고정되지 않은 번역이 다음 읽기까지 사라진다.
- 버릴 글자까지 모두 인식한다. 위치만 먼저 찾아 말풍선 밖을 걸러 내면 더 빨라질 수 있다.
