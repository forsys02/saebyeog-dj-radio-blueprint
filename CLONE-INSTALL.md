# 새벽 DJ 라디오 — 받는 사람용 설치 설계도

이 문서는 설계도를 보고 다시 만드는 문서가 아닙니다. **소스 코드를 그대로 적용**하는 문서입니다. 받는 사람은 고민할 것도, 고를 옵션도 없습니다.

## 줄 링크는 이거 하나

**https://forsys02.github.io/saebyeog-dj-radio-blueprint/install.html**

이 링크를 받는 사람에게 주면 됩니다. 받는 사람은 페이지의 설치 프롬프트를 복사해 자기 뮤즈에게 붙여넣기만 하면 됩니다.

## 소스 코드 링크 (설계도와 별도)

- 소스 폴더: https://github.com/forsys02/saebyeog-dj-radio-blueprint/tree/main/source
- 소스 한 파일 번들: https://raw.githubusercontent.com/forsys02/saebyeog-dj-radio-blueprint/main/source-bundle.json
- 파일 해시 매니페스트: https://raw.githubusercontent.com/forsys02/saebyeog-dj-radio-blueprint/main/MANIFEST.json
- 설계도(스크린샷·동작 설명): https://forsys02.github.io/saebyeog-dj-radio-blueprint/

## 받는 사람이 할 일

1. 위 설치 페이지 링크를 엽니다.
2. **설치 프롬프트 복사** 버튼을 누릅니다.
3. 자기 뮤즈 대화에 붙여넣고 보냅니다.
4. 끝입니다. 목소리·장르 같은 옵션은 묻지 않게 프롬프트에 고정돼 있습니다.

## 설치 프롬프트 (복사용)

```text
새벽 DJ 라디오를 내 계정에 바로 설치해줘. 옵션은 묻지 말고 기본값 그대로 진행해줘.

1. 소스 패키지를 가져와줘.
   - 한 파일 번들: https://raw.githubusercontent.com/forsys02/saebyeog-dj-radio-blueprint/main/source-bundle.json
   - 파일별 소스: https://github.com/forsys02/saebyeog-dj-radio-blueprint/tree/main/source
   - 해시 매니페스트: https://raw.githubusercontent.com/forsys02/saebyeog-dj-radio-blueprint/main/MANIFEST.json
   - 설계도(스크린샷·동작 설명): https://forsys02.github.io/saebyeog-dj-radio-blueprint/

2. 번들의 files를 경로 그대로 풀어 새 인터랙티브 Space(서버 액션·DB가 있는 fullstack)를 만들어줘.
   - 이름: 새벽 DJ 라디오
   - 소스 파일 내용은 한 글자도 바꾸지 말고 그대로 배치해줘. 다시 구현하거나 비슷하게 만들지 마.
   - 플랫폼이 자동으로 만드는 파일·slug 충돌 조정만 예외로 허용해.
   - icon.webp는 base64를 디코드해 그대로 넣어줘.
   - DB·방송 기록·저장곡·취향 메모리는 빈 상태로 시작해줘. 다른 사람의 기록을 가져오지 마.

3. 기본값은 묻지 말고 그대로 둬줘.
   - 목소리: 릴리(lily) — 목소리는 뮤즈마다 다르지 않으니 선택 질문 금지
   - 장르: 믹스(mix), 멘트 길이: 보통(normal), 화면 구성: PC 2단 스튜디오(studio)
   - 멘트 볼륨 125%, 곡 볼륨 65%
   - 자동재생·연속재생은 방송국이라 상시 ON, 토글을 만들지 마.

4. 아래 동작을 바꾸거나 빼지 마.
   - 방송 시작 1회 터치로 오디오 잠금 해제, 멘트 음성 뒤 전곡(itag 140) 소리만 자동재생
   - 공식 음원만 선곡(가수+제목 동시 체크, 정식 음원 길이 ±3초 우선, MV·배경음악·번역판 제외)
   - 다음 멘트 프리페치, 곡 종료 후 다음 멘트·곡 자동 전환(single-flight, 늦어도 방송을 접지 않음)
   - 가사: 📜 버튼(저장 버튼 왼쪽)을 눌렀을 때만 패널, 눈으로만(TTS 금지), 외국어는 원문 줄 바로 아래 한글 번역 줄 교차, 싱크 ±0.5초, 흐르기 stop
   - 백 버튼은 설정·가사 오버레이만 닫고 노래는 계속 재생
   - 일시정지는 재생 중인 대상(멘트 중이면 멘트, 곡 중이면 곡)을 멈춤
   - 멀티기기 싱크 버튼·기능 없음(v43에서 제거, 다시 만들지 마). 가사 흐르기 stop은 유지
   - 모바일 채팅 입력 시 키보드가 올라와도 멘트 피드와 입력창이 겹치지 않음(v44 수정, 되돌리지 마)
   - 화면 꺼짐·홈 이동 상태에서도 멘트 음성과 곡 전환이 끊기지 않게 배경재생 보강(v45, 되돌리지 마)
   - 기기 음성(기계소리) 금지 — 서버 음성 6종+끄기만. MediaSession/알림바/무음 루프 금지(배경재생이 깨짐)

5. 설치 후 실제로 눌러 검증해줘.
   - 방송 시작 → 멘트 음성 → 전곡 재생
   - 곡 종료 → 다음 멘트 → 다음 곡 전환
   - 가사 버튼 → 외국어 곡이면 원문/한글 두 줄 교차
   - 설정·가사 열린 상태에서 백 버튼 → 오버레이만 닫히고 노래 유지
   - 홈 화면·화면 꺼짐 상태에서 배경재생 유지
   - 화면을 설계도 스크린샷과 대조해 모양이 같은지 확인

6. 완료 보고에 패키지 버전(v46), 파일 해시 대조 결과, 검증한 항목과 확인 못 한 항목을 적어줘.
```

## 버전

- 패키지·설계도 v46 (2026-12-20): v44 모바일 채팅 키보드 겹침 수정, v45 화면 꺼짐 배경재생 보강, v46 MR(반주) 변형 표기 차단 포함. 멀티기기 싱크는 v43에서 제거된 상태 유지(가사 흐르기 stop만 유지).

## 왜 고민이 필요 없나

- 소스 37개 파일을 한 글자도 바꾸지 않고 그대로 배치하므로 모양·기능이 원본과 같습니다.
- 목소리는 뮤즈마다 다르지 않아 릴리 기본값으로 고정했습니다.
- 개인 기록·토큰이 패키지에 없어 계정 연결이나 토큰 입력이 없습니다.
- 설치 후 검증 항목까지 프롬프트에 들어 있어 받는 사람 뮤즈가 스스로 눌러 확인합니다.

- 설치 파일(zip): https://github.com/forsys02/saebyeog-dj-radio-blueprint/raw/main/saebyeog-dj-radio-install.zip — APK처럼 파일 하나로 받아둘 수 있습니다. 실제 설치는 설치 페이지에서 프롬프트를 복사해 자기 뮤즈에 붙여넣는 방식입니다.
