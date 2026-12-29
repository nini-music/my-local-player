# 기니 뮤직 🎧

**내 폰에 담은 음원 + SoundCloud · Spotify 공식 임베드로 듣는 프라이빗 뮤직 플레이어 (PWA)**

음원 파일(MP3 · M4A · WAV · FLAC · OGG · AAC)을 올리면 브라우저의 **IndexedDB**에만 저장되고,
서버로는 아무것도 전송되지 않는 개인용 음악 플레이어입니다.
**v2**에서는 SoundCloud · Spotify 링크를 **각 서비스의 공식 oEmbed / iframe 임베드 플레이어**로 앱 안에서 바로 재생합니다.
**v3**에서는 「우리 노래」와 같은 디자인 패밀리(상단바 · 하단 탭 · 미니 플레이어 · 풀스크린 「지금 재생」)로 리디자인하고, **리마스터 앱 아이콘**과 **공유 임베드 목록(`shared-embeds.json`)** 을 더했습니다.
**v3.1**에서는 SoundCloud 공식 **Widget API**를 연동해 임베드 트랙이 끝나면(`FINISH`) 현재 대기열의 다음 곡으로 **자동 전환**합니다.
(음원 추출·리핑·프록시 없음 · 계정 · 로그인 · 광고 · 추적 없이 오프라인에서도 동작)

- 라이브: https://nini-music.github.io/my-local-player/
- 실행 방법: 위 주소를 폰 브라우저(크롬/사파리)에서 열고 **＋ 내 폰 파일 추가** → 음원 선택
- 홈 화면에 추가하면 앱처럼 전체 화면으로 열립니다.

## ✨ 기능

### 완전 로컬 저장 (IndexedDB)
- **＋ 내 폰 파일 추가** — 여러 파일 한 번에 선택(드래그 앤 드롭도 지원)
- **ID3v2 태그 파싱**(순수 JS, 외부 CDN 없음): 제목 · 아티스트 · 앨범 · 내장 커버(APIC) 추출
- 태그가 없으면 **파일명 파싱**(`아티스트 - 제목.mp3`, 앞 번호 제거)
- **곡 정보 수정**: 제목 · 아티스트 · 앨범 · 커버 사진 교체(512px로 자동 축소) · 가사 직접 입력
- **곡 삭제**: 확인 후 IndexedDB의 음원 blob·커버까지 완전 삭제
- **저장 용량 표시**: `navigator.storage.estimate()` 사용량/최대 용량 + 음원 파일 합계
- 🔒 *"음원 파일은 이 기기 브라우저에만 저장되며 외부로 전송되지 않습니다"* 안내

### 보관함 · 플레이리스트
- ❤️ **좋아요한 곡** — 전체 재생 / 셔플
- 🎵 **나만의 플레이리스트** — 이름·메모와 함께 생성, 이름·메모 수정, 삭제(확인 시트)
- 플리 상세 화면의 **＋ 곡 추가** — 보관함의 곡을 **검색 + 다중 체크박스로 한 번에 여러 곡 담기**
- 플리 안에서 곡 **순서 이동(↑/↓)**, **곡 빼기(✕)**, 전체 재생 / 셔플
- 지금 재생 화면의 **＋ 플리 담기** 버튼
- 💿 내 음악 전체 목록 — 최근 추가순 / 제목순 / 아티스트순 / 많이 들은순 정렬

### 재생 엔진
- **단일 `<audio>` 요소 전환** — 다음 곡으로 넘어갈 때 자동재생이 막히지 않는 안정 패턴
- **MediaSession API** — 잠금화면·알림바에 곡 제목·아티스트·커버 표시, 재생/일시정지/이전/다음/시크 제어
- **백그라운드 재생 안전** — EQ·808·공간감은 기본 OFF, 켰을 때만 `AudioContext`를 지연 연결
- 하단 네비게이션(홈 · 보관함 · 검색 · 설정) + 미니 플레이어 + 풀스크린 「지금 재생」
- **커버·미니바 좌우 스와이프**로 이전/다음 곡, **대기열(Queue)** 보기 · 순서 변경 · 빼기
- **5밴드 EQ** (프리셋: OFF / 힙합 / 베이스 부스트 / 보컬 / 새벽 감성 / 커스텀)
- **808 베이스 부스트** · **이어폰 공간감**(합성 임펄스 컨볼루션)
- **A-B 구간 반복** · **배속 0.5x ~ 2.0x** · **취침 타이머**(15/30/45/60분 · 현재 곡 끝)
- **캔버스 비트 비주얼라이저** (EQ OFF일 때도 리듬 반응 가짜 모션, 켜면 실측 스펙트럼)
- **최근 들은 곡** · **많이 들은 TOP 10** · **가사 보기**
- **컬러 테마 4종**: 다크 힙합(기본) · 딥 퍼플 · 에메랄드 · 크림슨

### SoundCloud · Spotify 공식 임베드 (v2)
- **＋ 외부 링크 추가 (사클 / 스포티파이)** — SoundCloud 트랙(`https://soundcloud.com/...`)이나 Spotify `track` · `album` · `playlist`(선택적 `/intl-ko/` 접두사) 링크를 붙여 넣으면 **공식 oEmbed**로 제목·아티스트·커버·공식 플레이어 주소를 자동으로 가져옵니다. oEmbed가 실패하면 제목·아티스트를 직접 입력해 폴백.
  - SoundCloud → `https://w.soundcloud.com/player/?url=…api.soundcloud.com/tracks/<id>…`
  - Spotify → `https://open.spotify.com/embed/<type>/<id>?utm_source=generator&theme=0`
- **기본 임베드 4개** — 저장소 루트의 **`shared-embeds.json`** 에서 불러와 자동 병합(오프라인이면 내장 기본값 폴백, 삭제하면 `sc_removed_ids` 플래그로 다시 자동 추가되지 않음)
  - ☁ `한번더!` — VINXEN (SoundCloud)
  - ☁ `14. 우울함의 손을 잡고서` — VINXEN (SoundCloud)
  - ☁ `속이 좁아 미안해` — VINXEN (SoundCloud)
  - 🟢 `ㅤ` — Spotify 플레이리스트 (`0kedPZofh0gHZrj6i9RVjk`, 표시 이름 U+3164 / 예전 `세` 로 저장된 트랙은 자동으로 `ㅤ` 로 갱신)
- 목록·플리에 **`SC` / `SP` 배지**로 표시. 누르면 로컬 `<audio>`·다른 임베드 iframe을 정지/언마운트하고 **하단 미니 임베드 도크**와 **풀스크린 「지금 재생」**에 **공식 iframe 플레이어**를 띄워 앱 안에서 그대로 재생합니다. (같은 iframe을 CSS로만 옮겨 재생이 끊기지 않음)
- 플레이리스트에 로컬 곡과 임베드 곡을 **함께 담기** (＋ 곡 추가 다중 체크 목록에도 `SC` / `SP` 배지)
- 안내 문구: *공식 SoundCloud / Spotify 임베드 재생 · EQ/808·오프라인은 로컬 파일 전용 (Spotify는 브라우저 로그인 시 풀곡, 미로그인 시 30초 미리듣기)*
- Spotify 플레이리스트 임베드는 「지금 재생」에서 `min(520px, 65vh)` 높이로 전체 곡 목록을 시원하게 표시
- **자동 다음 곡 (v3.1 · SoundCloud 공식 Widget API)** — index.html 에서 `https://w.soundcloud.com/player/api.js` 를 `defer` 로 불러오고, SoundCloud iframe 을 마운트할 때 `SC.Widget(iframe)` 을 바인딩합니다. `SC.Widget.Events.FINISH` 를 받으면 현재 대기열(내 음악 전체 · 플레이리스트 · 셔플 · 반복 모드)을 존중하는 `nextTrack(true)` 으로 다음 곡으로 넘어가고, 전환 전 기존 widget 리스너를 `unbind` 합니다. `READY` 에서는 `widget.play()` 도 한 번 더 시도합니다(autoplay 거부는 조용히 무시). 오프라인·차단으로 api.js 가 없어도 `window.SC && window.SC.Widget` 가드로 앱은 그대로 동작합니다.

### 📤📥 공유 임베드 목록 (v3)
- 저장소 루트 **`shared-embeds.json`** — `{ version, updatedAt, items: [...] }` 정형 스키마로 공식 임베드 링크 목록을 보관. 앱 실행 시 `./shared-embeds.json?t=…` 를 받아 없는 임베드를 자동 병합합니다. (Service Worker가 **network-first** 로 처리해 목록을 바꾸면 새로고침 한 번에 반영)
- **보관함 › ☁️ 사클 · 스포티파이 임베드** 카드와 **＋ 외부 링크 추가** 시트의 **`📤 공유 목록 내보내기`**(JSON 복사 + `gini-shared-embeds-YYYY-MM-DD.json` 다운로드) · **`📥 공유 목록 가져오기`**(JSON 파일 선택) 버튼으로 친구와 공식 임베드 목록을 주고받습니다.
- **MP3 등 음원 파일은 절대 포함되지 않습니다** — 내보내는 항목은 `id · source · title · artist · sourceUrl · embedSrc · artworkUrl · extId · extType` 뿐이며, 가져올 때도 공식 호스트(`w.soundcloud.com/player/`, `open.spotify.com/embed/`)만 허용합니다.

### 백업 · PWA
- **메타데이터 백업(JSON 내보내기/가져오기)** — 플레이리스트·좋아요·곡 정보·가사.
  음원 파일 자체는 백업에 포함되지 않으며 기기에 그대로 남습니다.
- `manifest.json` + `sw.js`(**gini-music-v3.1**) — 앱 셸만 캐시, `shared-embeds.json` 은 network-first, 오디오·Blob·외부 도메인(임베드 · `w.soundcloud.com/player/api.js`) 요청은 절대 가로채지 않음
- **홈 화면 설치 버튼** — `beforeinstallprompt` 실행 + iOS/Android/PC 수동 안내

## 📁 구조

```
index.html        앱 마크업 · SVG 아이콘 스프라이트 · 시트/모달
styles.css        「우리 노래」 복제판 디자인 토큰 · 4가지 컬러 테마
app.js            IndexedDB · ID3 파서 · 재생 엔진 · EQ/FX · 비주얼라이저 · 공유 임베드 · UI 로직
sw.js             오프라인 앱 셸 Service Worker (gini-music-v3.1 · shared-embeds.json network-first)
manifest.json     PWA 매니페스트
shared-embeds.json  공유 임베드 목록 (공식 SoundCloud·Spotify 링크만, 음원 파일 없음)
icon-192.png      앱 아이콘 (리마스터)
icon-512.png      앱 아이콘 (리마스터)
.nojekyll         GitHub Pages Jekyll 비활성화
```

> 이 저장소에는 **어떤 음원 파일도 포함되어 있지 않습니다.** 코드·아이콘·문서만 있습니다.
> 저장소의 코드는 외부 CDN·빌드 도구 없이 순수 HTML/CSS/JS로 동작합니다.

## 🔒 개인정보

- 음원 파일은 사용자의 브라우저 IndexedDB에만 보관되며 어디로도 전송되지 않습니다.
- SoundCloud · Spotify 곡은 각 서비스의 공식 oEmbed(정보 조회)와 공식 iframe 임베드 플레이어(재생)만 사용합니다. 음원 추출·리핑·프록시는 없습니다.
- 계정·로그인·분석·광고 없음.
- 브라우저 데이터를 지우면 저장한 음원도 함께 사라집니다.

## 🛠️ 로컬에서 실행

```bash
# 아무 정적 서버나 사용 (Service Worker는 http(s)에서만 동작)
python3 -m http.server 8080
# → http://localhost:8080/
```

## 📌 참고

- iPhone은 홈 화면에 추가한 PWA에서만 백그라운드 오디오가 안정적입니다.
- 밴드·브라우저 저장 용량은 기기와 브라우저에 따라 다릅니다.
- 외부 폰트·라이브러리를 쓰지 않아 오프라인에서도 동일하게 보입니다.
