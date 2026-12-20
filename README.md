# 새벽 DJ 라디오 — 복제 설계도 + 바로 설치 패키지

방송 시작 한 번 누르면 DJ가 목소리로 멘트 치고 곡을 전곡 재생하며, 곡이 끝나면 다음 멘트와 다음 곡이 끊김 없이 이어지는 개인 라디오 방송국 앱입니다.

## 바로 설치하기 (옵션 없음)

새로 설치하는 사람이 따로 고를 옵션은 없습니다. 목소리는 뮤즈마다 다르지 않으므로 기본값 그대로 설치합니다.

받는 사람에게 줄 링크는 이거 하나입니다: **https://forsys02.github.io/saebyeog-dj-radio-blueprint/install.html**

1. [설치 페이지](https://forsys02.github.io/saebyeog-dj-radio-blueprint/install.html)에서 설치 프롬프트를 복사합니다.
2. 자기 뮤즈에게 붙여넣습니다.
3. 그 뮤즈가 소스 패키지를 받아 자기 계정에 모양·기능이 똑같은 새벽 DJ 라디오를 만듭니다.

## 구성

| 파일 | 내용 |
|---|---|
| [install.html](https://forsys02.github.io/saebyeog-dj-radio-blueprint/install.html) | 받는 사람에게 줄 설치 페이지 (복사 버튼) |
| [CLONE-INSTALL.md](CLONE-INSTALL.md) | 받는 사람용 설치 설계도 |
| [INSTALL.md](INSTALL.md) | 복사용 설치 프롬프트와 패키지 설명 |
| [source/](https://github.com/forsys02/saebyeog-dj-radio-blueprint/tree/main/source) | 소스 코드 링크 (설계도와 별도) |
| `source-bundle.json` | 소스 37개 파일 전체를 한 파일에 담은 번들 |
| `source/` | 같은 소스를 파일별로 펼친 폴더 |
| `MANIFEST.json` | 파일별 바이트 수·SHA-256 해시와 기본값 |
| [설계도 HTML](https://forsys02.github.io/saebyeog-dj-radio-blueprint/) | 기능별 스크린샷 26장 포함 설계도 (공식 주소, 최종본) |
| [saebyeog-dj-radio-blueprint.md](saebyeog-dj-radio-blueprint.md) | 설계도 마크다운 원본 |

## 버전

- 패키지·설계도 v45 (2026-12-20): v44 모바일 채팅 키보드 겹침 수정과 v45 화면 꺼짐 배경재생 보강 포함. 멀티기기 싱크는 v43에서 제거된 상태 유지.
- 설계도 v46 (2026-12-20): MR(반주) 변형 표기(mr·Mr·M.R.·MR버전·mrver·엠알·off vocal·보컬제거·backing track·Inst.·인스트·노래방 등) 차단. **주의: 복제 패키지는 아직 v45라 v46 MR 차단이 들어 있지 않으며, 새로 설치하면 v45가 됩니다. v46 소스로 패키지 재생성은 별도 작업입니다.**

## 기본값

- 목소리 릴리, 장르 믹스, 멘트 길이 보통, PC 2단 스튜디오
- 멘트 볼륨 125%, 곡 볼륨 65%
- 자동재생·연속재생 상시 ON (방송국이라 토글 없음)

## 개인정보

패키지에 개인 방송 기록·채팅·저장곡·취향 메모리·토큰·비밀번호가 들어 있지 않습니다. 설치한 사람의 기록은 그 사람 Space 안에만 쌓이며, MCP·터널·토큰 입력이 필요 없습니다.

## 핵심 동작

- 멘트 음성 뒤 전곡 소리만 자동재생, 곡 재생 중 다음 멘트 프리페치
- 공식 음원만 선곡 (가수+제목 동시 체크, MV·배경음악·번역판 제외)
- 가사 패널: 외국어 원문 줄 아래 한글 번역 줄 교차, 눈으로만
- 백 버튼은 오버레이만 닫고 노래 유지, 배경재생 유지 (MediaSession 금지)
- 모바일 채팅 입력 시 키보드 겹침 없음 (v44), 화면 꺼짐 배경재생 보강 (v45)
- 주제를 잡으면 해제할 때까지 모든 선곡이 그 방향을 따름

- 설치 파일(zip): https://github.com/forsys02/saebyeog-dj-radio-blueprint/raw/main/saebyeog-dj-radio-install.zip — APK처럼 파일 하나로 받아둘 수 있습니다. 실제 설치는 설치 페이지에서 프롬프트를 복사해 자기 뮤즈에 붙여넣는 방식입니다.
