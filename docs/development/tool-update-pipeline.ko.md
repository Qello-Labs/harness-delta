# 도구 업데이트 파이프라인: 탐색과 정적 평가

[English](tool-update-pipeline.md)

이 문서는 유지보수자용 도구 업데이트 파이프라인을 다룹니다. 공식 메타데이터에서
Codex CLI 또는 Claude Code의 현재 안정 릴리스를 찾고, 그 후보를 이 저장소가 선언한 경로와
비교하며, 기계 차이 레코드를 수집하고, 권한 없는 승격 제안을 준비합니다. 후보는 지원이
아니고, 평가는 허용(admission)이 아니며, 어떤 레코드도 기본값을 바꾸지 않습니다.

## 파이프라인이 하는 일

- `discover`는 한 제품의 공식 GitHub 릴리스와 npm 패키지 메타데이터를 읽습니다.
  변경 불가능한 관측(observation) 레코드를 쓰고, 성공하면 변경 불가능한 후보(candidate)
  레코드도 씁니다.
- `assess`는 후보, 그 후보를 만든 관측, 선택적 검토 기준선, 선택적 계약 검토 레코드를 몇 개든
  읽습니다. 현재 저장소 소스를 투영해 변경 불가능한 평가(assessment) 레코드를 씁니다.
- `record-review`는 사람이 작성한 계약 검토 레코드를 검증하고 게시합니다. 판단을 직접 만들어
  내지는 않습니다.
- `difference-job`, `collect-difference-evidence`, `judge`는 기계 차이 레코드를 만들고,
  `assess --judgment`는 별도 채널로 이를 읽습니다
  ([기계 차이 명령](#기계-차이-명령) 참고).
- `prepare-promotion`과 `reconcile-promotion`은 명시적 입력 목록을 오프라인에서 권한 없는
  승격 proposal로 바꿉니다([승격 명령](#승격-명령) 참고).

아무것도 설치하지 않고 벤더 바이너리도 실행하지 않습니다. 세션, 사용자 데이터베이스, 도구
설정을 읽지 않으며 허용, 기본값, CI, 추적 파일도 바꾸지 않습니다. `discover`, `scheduled-discover`,
`collect-difference-evidence`는 공식 엔드포인트에 고정된 읽기 요청만 보내고,
호출자가 지정한 URL 매개변수는 쓰지 않습니다. 명시적으로 제공한 GitHub 토큰은 요청 헤더에서만
사용하며 레코드에 보관하지 않습니다.

로컬 래퍼는 `discover`, `assess`, `scheduled-discover`, `verify-event-log`, `notify-ops`,
`confirm-ops-test`, `transition-to-anchored`, `sync-anchors`만 허용합니다.
stdout에 JSON 한 줄만 출력하고 stderr에는 아무것도 출력하지 않습니다. npm을 쓸 때 이 보장을
받으려면 `npm run --silent`를 사용하세요. `--silent`를 빼면 npm 자체 배너와 로컬 인자나
경로가 포함될 수 있는 실패 메시지가 출력됩니다.

도구는 계약 검토를 직접 수행하지 않습니다. 유지보수자가 수동으로 내린 판단을 기록하고 읽을 뿐입니다.
적합성, 회귀, 허용, 기본값 승격은 이 파이프라인 밖의 별도 단계입니다.
저장소 소유 [admitted Claude runner](tool-update-conformance.ko.md)는 합성 테스트 범위가
있지만 실제 바이너리 합격 검증과 실행 승인은 별개입니다.

## 사전 준비

- Node 24 또는 26을 쓰는 체크아웃. 명령이 Node를 설치하지는 않습니다.
- [CONTRIBUTING](../../CONTRIBUTING.md#development-environment)에 따라 `npm ci`로 의존성을 설치합니다.
- Git이 추적하지 않고 심볼릭 링크가 아닌 개인 로컬 출력 디렉터리. 레코드는 공유 산출물 밖인
  이곳에 둡니다.

상위 디렉터리의 심볼릭 링크도 거부합니다. macOS에서는 `/var` 또는 `/tmp` 아래 임시 경로를
전달하기 전에 실제 물리 경로로 정규화하세요.

`assess`는 기존 lockfile 의존성으로 현재 TypeScript 소스를 개인 임시 디렉터리에 컴파일합니다.
오래된 `dist` 빌드는 쓰지 않습니다.
명령형 코드에 있는 작업·토폴로지 규칙은 검토된 소스 다이제스트와 대조합니다. 해당 소스가
바뀌면 `source_scope_changed`로 멈추며, 유지보수자가 규칙을 다시 검토하기 전까지 과거 범위를
조용히 재사용하지 않습니다.

현재 `static-assessment-v7` writer는 256 KiB 레코드 제한 안에서 중복 제거된 경로
정확히 91개를 수집하며 여유 항목은 없습니다. 로드하는 모듈과 검토된 범위 파일 외에
해시 전용 입력—로드하거나 import를 따라가지 않음—으로 후보 파서(`src/nested-candidate.ts`,
`src/codex-candidate-rollout.ts`), window 설치기·번들·execution-pin 입력, 승격
레지스트리·denial 파일, v7 권한 경로 네 개(`src/binding/session-binding-promotion.ts`,
`src/claude-process-binary-fields.ts`, `src/core/ordinary-window-control.ts`,
`src/core/ordinary-window-segment.ts`)를 포함합니다. 평가는 Store를 생성하거나 로컬
denial을 조회하지 않으며, 해시 전용 파일의 변경은 `source_scope_changed`가 아니라
`baseline_source_changed` 또는 `review_source_changed`로 나타납니다. execution pin은
별도로 전체 source와 build 트리를 고정합니다. 과거 closure(`static-assessment-v1` 32개
경로부터 `static-assessment-v6` 87개 경로, schema 1–10)는 다시 쓰지 않고 고정된 과거
기록으로 계속 읽을 수 있으며, 오래된 digest로는 현재 계약 검토 게이트를 닫을 수 없고
입력 추가가 정확 지원이나 활성화를 바꾸지 않습니다.

## 후보 탐색

npm 진입점을 사용하세요:

```sh
out="$HOME/tool-update-records/codex"
npm run --silent tool-update:discover -- --product codex --out "$out"
```

또는 기존 명령을 직접 실행하세요:

```sh
out="$HOME/tool-update-records/codex"
node scripts/tool-update.mjs discover --product codex --out "$out"
```

Claude Code는 `--product claude_code`를 씁니다. 검토 범위를 붙이려면
`--baseline "$baseline_file"`을 추가합니다([검토 기준선](#검토-기준선) 참고).

명령은 JSON 한 줄을 출력합니다.

```json
{"status":"metadata_reconciled","candidate_id":"<64 hex>","observation_id":"<64 hex>","heads":{"github":"<version>","npm_latest":"<version>","npm_stable":"<version>"}}
```

공식 저장소 이름과 숫자 ID를 먼저 확인한 뒤 GitHub가 지정한 `/releases/latest`를 npm의
`latest` 태그 및 가장 높은 안정 버전과 대조합니다. GitHub의 latest를 과거 전체 릴리스의
최대 semantic version이라고 간주하지 않습니다. 기준선이 없으면 이 대상만 고정합니다.
기준선이 있으면 가장 이른 명시적 기준선부터 대상까지 양 끝을 포함한 npm 안정 버전들이 검토
범위입니다. 선택한 각 버전은 GitHub의 공개된 안정 릴리스 및 정확한 태그 커밋과 일치해야 합니다.
태그 조회는 현재 GitHub latest 태그와 같은 접두사 표기를 사용합니다.
다른 태그 표기는 조회하거나 충돌 여부를 검사하지 않습니다.
GitHub에만 존재하는 중간 릴리스나 GitHub 전체 이력은 검증하지 않습니다. 과거 릴리스 목록의
페이지를 요청하거나 따라가지 않습니다. 끝내기 전에 변경 가능한 리소스를 ETag나 반복
다이제스트로 다시 검증합니다. GitHub latest 및 태그별 릴리스 객체는 반복 조회와 재검증 모두
정확히 `id`, `tag_name`, `draft`, `prerelease`의 정규 투영을 비교합니다. 소비하는 값이 바뀌면
계속 `metadata_drift`로 실패하지만, 첨부파일 다운로드 횟수 같은 미사용 필드나 JSON 공백은
drift를 일으키지 않습니다. 알 수 없거나 잘못된 릴리스 데이터는 계속 거부합니다.
저장소 메타데이터, 태그 ref, npm 메타데이터와 나머지 리소스는 원시 바이트 비교를 유지합니다.
조건부 304, Link 처리, 바이트/요청/기한 제한과 실패 코드는 바뀌지 않습니다.
전체 40자리 16진 SHA로 지정한 annotated tag 객체는 다시
검증하지 않으며, 저장소 메타데이터, 릴리스 메타데이터, 태그 ref와 npm 메타데이터는 계속
재검증합니다. 같은 리소스를 작업 안에서 반복 조회하면 해당 리소스의 비교 다이제스트가
일치해야 하며, SHA 객체는 원시 바이트 검사를 유지합니다.
관측의 `checks[].sha256`은 최초 응답의 원시 해시 또는 순서 있는 다중 부분 다이제스트이고,
`checks[].validator`는 최초 ETag 해시, 다중 부분 다이제스트 또는 null을 유지합니다.
투영 해시나 나중 응답의 증거로 교체하지 않습니다. 최초 응답과 시계 입력이 같으면 레코드
바이트와 ID가 유지됩니다. 무시하는 바이트나 검증자가 바뀌면 이 원시 증거 때문에 관측 ID는
달라질 수 있지만, 소비하는 값이 같으면 후보 ID는 유지됩니다.
변경이 감지되거나 예산이
바닥나면 성공이 아니라 `discovery_incomplete`입니다. 이 검사가 주는 것은 제한된 조회 일관성입니다.
GitHub와 npm에 걸친 원자적 스냅샷이 아니므로 그렇게 설명하지 마세요.

탐색이 실패해도 저장소를 쓸 수 있으면 정리된 관측 레코드를 씁니다. 이때 `candidate_id`는
`null`이고 종료 코드는 2입니다. 예전에 성공한 관측이 실패한 관측을 대신하는 일은 없습니다.

명시적인 토큰이 없으면 인증 없는 공개 요청을 사용합니다. GitHub의 비인증 기본 한도는
[출발 IP별 시간당 60회](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)이며,
재검증과 태그 해석도 요청을 소비합니다. 로컬의 512개 응답 상한이 업스트림 할당량을 늘리지는
않습니다. `rate_limited`이면 탐색은 불완전하게 남습니다.
자동 재시도나 자격 증명 탐색은 하지 않습니다. 네트워크 명령은 선택적인 환경 변수
`HARNESS_DELTA_GITHUB_TOKEN`만 읽습니다. 비어 있지 않은 값은 `https://api.github.com`에만
Bearer authorization 헤더를 보내도록 명시적으로 선택합니다. npm이나 거부한 cross-origin
redirect에는 보내지 않습니다. `GITHUB_TOKEN`, `gh` 설정과 keychain은 읽지 않습니다.
비어 있지 않은 값은 RFC 6750의 ASCII `b64token` 문자와 선택적인 끝의 `=` 패딩만
허용합니다. 탭을 포함한 공백, 제어 문자, DEL과 ASCII 밖의 문자는 fetch 전에 고정 실패
코드로 거부합니다. 401은 탐색의 기존
`http_error` 사유 또는 수집기의 `source_http_error` 실패를 사용합니다. 자격 증명은 레코드,
ID나 진단에 포함하지 않으며, 응답이 같으면 인증 유무와 관계없이 동일한 레코드를 생성합니다.
인증은 로컬 제한을 높이거나 업스트림 할당량을 보장하지 않습니다.
검토 버전 하나마다 재검증을 포함해 여러 GitHub 요청이 필요합니다. 오래된 기준선은 로컬 상한에
훨씬 못 미쳐도 업스트림 할당량을 소진할 수 있습니다. 기준선은 제한을 우회하기 위해서가 아니라
실제 계약 검토를 마친 뒤에만 앞으로 옮기세요.

압축 해제 후 응답 상한은 릴리스 객체 64MiB, npm 32MiB, 나머지 GitHub 응답 4MiB입니다.
최초 조회와 재검증은 총 512MiB 예산을 공유하며, 120초 기한은 유지합니다. 큰 릴리스 첨부파일
메타데이터는 필요한 필드만 투영한 뒤 버리고 레코드에 저장하지 않습니다. 범위 지정 방식은
전체 과거 이력 완전성을 주장하지 않고 전체 이력 페이지네이션을 피합니다.

새 관측은 `schema_version: 2`와 `inventory_scope: "latest_and_npm_review_range"`를 씁니다.
평가는 schema 11으로 관측의 범위를 전달하며, schema-1 입력에는 `legacy_full_inventory`를
표시합니다. 기존 schema-1 관측과 평가는 다시 쓰지 않고 계속 읽을 수 있습니다. legacy 범위 표시는
과거 레코드 형식을 나타낼 뿐 검증 범위에 대한 인증된 증거는 아닙니다. 후보의
schema와 식별자는 바뀌지 않습니다. `metadata_reconciled`는 표시된 범위만 증명하며 전체
과거 이력이나 실제 실행 호환성을 증명하지 않습니다.

## 로컬 탐색 예약

로컬 앵커링 모드에서는 두 제품이 비공개 데이터베이스를 공유하게 하고, 앵커 파일은
데이터베이스 디렉터리 밖에 두세요. 모드를 전환한 뒤에는 [앵커 모드 안내](#p2c-앵커-모드-전환)를 따르세요.

```sh
out="$HOME/tool-update-records"
state_db="$HOME/tool-update-state/discovery.sqlite"
anchor_file="$HOME/tool-update-anchor/discovery.jsonl"
npm run --silent tool-update:scheduled-discover -- --product codex --out "$out" \
  --state-db "$state_db" --anchor-file "$anchor_file" --retain-observations 30
node scripts/tool-update-command.mjs verify-event-log --state-db "$state_db" --anchor-file "$anchor_file"
```

Claude Code는 `--product claude_code`를 사용합니다. 성공 여부와 관계없이 제품당 UTC 하루
한 번의 탐색 기회를 사용합니다. 자동 재시도는 없으며, 다른 실행이 진행 중이면 조회 전에
중단합니다. 다음 날 동일한 후보 ID를 찾으면 새 관측과 함께 `discovery_deduplicated`,
`wake: false`를 반환합니다. 새 후보는 `candidate_detected`, `wake: true`를 반환합니다.
메타데이터 확인에 실패하면 `discovery_failed`를 기록하고 저장소에 쓸 수 있으면 실패
관측을 남깁니다. 레코드 기록에 실패해도 해당 날짜의 탐색 기회는 소진되지만 후보를
발견한 것으로 기록하지 않습니다. 이전 성공이 실패를 대신하지 않습니다. `wake`는
로컬 출력 필드이며 알림이 아닙니다.

보존 대상은 최신 `--retain-observations`개 관측(기본 30, 범위 1–3650), 현재 관측,
그리고 최초 발견 이벤트가 참조하는 모든 관측입니다. 참조되지 않는 오래된 관측 파일만
삭제합니다. 후보 파일, 이벤트 행, 앵커는 삭제하지 않습니다. 삭제 작업에 실패해도
앵커에 기록된 결과는 `observations_pruned: 0`과 함께 반환합니다.

로컬 SQLite WAL 로그는 제품별 이벤트를 해시 체인으로 연결하고 별도의 로컬 앵커에
이벤트마다 일치하는 한 줄을 추가합니다. 예약 실행이 진행 중이지 않을 때
`verify-event-log`를 별도로 실행하세요. 이 명령은 읽기 전용으로 두 레인을 검증합니다.
로컬 앵커링은 두 사본을 함께 되돌리는 롤백까지 막지는 못합니다.

중단된 실행 이후 `concurrent_run_active`가 발생하면 예약을 일시 중지하고, 예약 탐색
프로세스가 실행 중이지 않은지 확인한 뒤 `<state-db>.lock`을 제거하세요. 예약을
재개하기 전에 `verify-event-log`를 실행하세요. 불일치, 롤백 또는 유실 등으로
`anchor_integrity_failed`가 나오면 예약을 중지한 상태로 데이터베이스와 외부 앵커
파일을 점검하세요. 두 레인 모두 조회 전에 중단하며 자동 복구하지 않습니다.

`renderLaunchdPlist`는 Node를 직접 호출하는 macOS 일일 달력 작업(기본 현지 시간
09:00)을 렌더링합니다. `standardOutPath`와 `standardErrorPath`에는 데이터베이스 및
레코드 디렉터리 밖에 있는 기존 비공개 로컬 디렉터리의 서로 다른 절대 파일 경로를
지정하세요. 표준 출력 파일에서 이벤트 기록 전 실패를 포함해 실행마다 남긴 JSON
한 줄을 확인할 수 있습니다. 렌더러는 작업을 설치하거나 로드하지 않으며, 작업은
로드 시 실행하거나 실패 후 재시작하지 않습니다. 예약 탐색은 외부 쓰기, 알림 발송,
원격 앵커링, 벤더 바이너리 실행을 하지 않으며 지원이나 허용을 주장하지 않습니다.

## 운영 알림 보내기

저장소와 이슈의 고정 ID, 승인 담당자의 사용자 ID와 로그인 이름을 담은 비공개 대상
JSON 파일(`$dest`)을 명시적으로 제공하세요. 비공개 운영 저장소에 대한 최소
`issues: write` 권한만 가진 전용 GitHub App의 설치 토큰을
`HARNESS_DELTA_OPS_GITHUB_TOKEN`으로 제공하세요. 이 명령들은 `GITHUB_TOKEN`,
`HARNESS_DELTA_GITHUB_TOKEN`, `gh` 설정을 읽지 않습니다.

```sh
npm run --silent tool-update:notify-ops -- --destination "$dest" --card "$card"
node scripts/tool-update-command.mjs confirm-ops-test --destination "$dest" \
  --task-id "$task_id" --task-nonce "$task_nonce" --issued-at "$issued_at"
```

`notify-ops`는 쓰기 전에 저장소의 숫자 ID와 비공개 여부, PR이 아닌 열린 이슈의
숫자 ID, 전송할 정확한 UTF-8 바이트를 검사합니다. 고정된 사람 담당자를 확인하거나
할당한 뒤 GitHub Mobile 알림을 위해 멘션합니다. `discovery_notice`와
`delivery_test_task` 카드는 범위가 제한된 ID, 열거 값, 개수, 다이제스트, 버전,
날짜, 고정 문구만 허용합니다. diff, 경로, 자유 텍스트, 비밀, 승인 명령은 거부합니다.

실제 전달을 기록하려면 승인 담당자가 휴대폰에서 테스트 카드를 확인한 뒤
`/done <task_id> <task_nonce>`만 정확히 답글로 남겨야 합니다. `confirm-ops-test`는
이슈를 직접 읽고, 작업 발행 시점 이후에 고정된 사람이 남긴 일치하는 미편집 댓글만
받아들입니다. 비밀 형태의 댓글이 있으면 해당 댓글을 출력하거나 원격으로 되돌려 보내지
않고 로컬 `secret_incident_detected` 플래그만 설정합니다. 합성 테스트 확인은 실제
휴대폰 알림의 증거가 아닙니다.

이 명령들은 알림 전용이며 운영 상태 저장소의 앵커링 모드를 바꾸지 않습니다. 권한을
부여하는 이벤트나 앵커를 게시하지 않고, 실행을 시작하거나 지원 또는 허용을 주장하지 않습니다.

## 후보 평가

npm 진입점을 사용하세요:

```sh
candidate_id="<id from discover>"
observation_id="<id from discover>"
npm run --silent tool-update:assess -- \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --out "$out"
```

또는 기존 명령을 직접 실행하세요:

```sh
candidate_id="<id from discover>"
observation_id="<id from discover>"
node scripts/tool-update.mjs assess \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --out "$out"
```

계약 검토 레코드마다 `--review "$review_file"`을 하나씩 추가할 수 있습니다([계약 검토 레코드](#계약-검토-레코드)
참고).

따옴표 안의 자리표시자는 `discover`가 출력한 ID로 바꿉니다. `--out`을 빼면 평가는 manifest
파일에서 두 단계 위인 레코드 루트에 저장됩니다. 탐색에 기준선을 썼다면 같은
`--baseline "$baseline_file"`을 넘깁니다. 성공하면
`{"status":"assessment_created","assessment_id":"..."}`를 출력하고 0으로 종료합니다.

## 레코드와 식별자

| 디렉터리 | 레코드 | 식별자 |
| --- | --- | --- |
| `observations/` | 한 번의 조회: UTC 확인 시각, 출처 ID, 응답 다이제스트와 검증자, 완전성, 고정 결과 코드 | 시각을 포함하므로 실제 재조회마다 새 ID |
| `candidates/` | 제품, 정확한 안정 버전, 태그와 커밋, npm 버전과 무결성 | 정규 릴리스 필드만 쓰므로 같은 릴리스는 같은 ID |
| `reviews/` | 한 레인과 한 릴리스 간선에 대한 수동 계약 검토 하나: 고정 코드와 다이제스트만 포함 | 정규 레코드 필드만 쓰므로 같은 검토는 같은 ID |
| `assessments/` | 후보 ID, 관측 ID, 기준선 다이제스트 또는 누락 상태, 소스 다이제스트, 규칙 개정판, 레인 결과, 제공·미사용 검토 ID(schema 3·4·6–11), 판단 ID(schema 7–11) | 이 입력 중 하나라도 바뀌면 달라짐 |

각 파일 이름은 정규 JSON에 대한 `<sha256>.json`입니다. 레코드는 한 번만 씁니다. 같은 바이트를
다시 쓰면 성공하고, 기존 ID에 다른 바이트를 쓰면 `record_conflict`로 실패합니다. 바뀌는 `latest`
별칭이나 `candidate.json`은 없습니다. 실행에서 출력된 ID로 레코드를 고르세요. 더 새 릴리스는
새 후보가 되며 예전 후보를 다른 대상으로 바꾸지 않습니다.

응답 검사마다 최초 `queried_at`과 마지막 성공 확인 `checked_at`을 따로 유지합니다.
실패 관측에는 일부만 재검증된 검사 기록이 들어갈 수 있습니다.

## 평가 읽기

결과는 코드가 소유한 모든 프로필에 대해 제품, 경로, 프로필, 작업, 토폴로지를 명시한 키로
나뉩니다. 정확 버전 전용 프로필과 미지원 프로필도 그대로 표시됩니다.

모든 레인은 정적입니다.

- 실제 실행 차원(invalidation, binary, permissions, config, authentication)은
  `not_assessed`입니다.
- 소비 계약 체크리스트는 모든 계약이 `unknown`인 상태로 시작합니다. 일치하는 검토 레코드만
  이를 바꿉니다.
- `contracts_reviewed`는 검토 레코드로 확정되지 않으면 `unknown`입니다(아래 참고). 적합성, 회귀,
  구현 검토, 허용, 기본값 승격은 항상 `not_assessed`입니다.

레인에 기준선 행이 있으면 범위는 `review_required`, 없으면 `baseline_missing`입니다. 어느 값도
릴리스가 동작한다는 뜻은 아닙니다.
`review_sources`는 허용 목록의 업스트림 소스·스키마 또는 changelog 경로를 각 릴리스 커밋에
연결합니다. availability는 `not_assessed`이며, 파일을 가져왔거나 계약을 검증했다는 주장이
아니라 검토할 항목입니다.
이 소스 경로는 검토 시작점이며 업스트림에서 이동할 수 있습니다. 검토 증거로 사용하기 전에
고정된 커밋에서 각 경로의 존재를 확인하세요.

### 선택 정책

검토 레코드가 있으면 현재 schema-11 수동 채널은 모든 레인에 엄격한 `selection_policy` 객체를
포함합니다. 고정된 schema 6도 같은 요구 사항을 유지합니다.

```json
{
  "parser_base_transition": "none | minor | major | null",
  "baseline_transition": "none | minor | major | null",
  "next_step": "<code>"
}
```

`parser_base_transition`은 파서 기준 버전과 대상을 비교하고, `baseline_transition`은 기준선 행의
`last_reviewed_version`과 대상을 비교합니다. 주 버전 번호가 다르면 `major`, 부 버전 번호가
다르면 `minor`, 패치 변경을 포함한 나머지는 `none`입니다. 파서 기준 버전이나 기준선 행이 없으면
문자열 `"null"`이 아닌 JSON `null`을 씁니다. 두 비교를 분리해서 보여 주며 기존의 통합 전이 사유는
그대로 유지합니다.

`next_step`은 기존 선택 경로를 설명합니다. 처음 일치하는 행을 적용합니다.

| 코드 | 조건 |
| --- | --- |
| `operation_unsupported` | 작업이 허용되지 않음 |
| `retired` | `retired` 사유가 있음 |
| `selected_exact` | 호환성이 결정되었고 파서 버전이 대상과 같음 |
| `selected_window` | 창(window)을 통해 호환성이 결정됨 |
| `exact_admission_required` | 아무것도 선택되지 않았고 `exact_only` 사유가 있음 |
| `older_version_unsupported` | 아무것도 선택되지 않았고 대상이 기존 창의 기준 버전 이하임 |
| `window_extension_required` | 창이 있고 대상이 상한 이상임 |
| `window_rule_required` | 창이 없고 정확 버전 전용 레인이 아님 |

어떤 `next_step` 값도 지원, 검증, 허용을 뜻하지 않습니다. `selected_*`는 파서 선택만 설명합니다.
소스 검토만으로 `exact_only`나 `no_window`를 해제할 수 없습니다.
[ADR 013](../decisions/013-forward-version-compatibility.md)에 따라 정확 프로필이 없는 이전 버전은
계속 미지원이며 `older_version_unsupported`에는 승격 경로가 없습니다. 이 설명은 사유, 호환성,
창, 검토 범위, 게이트, 실제 실행 검사를 바꾸지 않습니다.
어느 상태에도 해당하지 않으면 경로를 추측하지 않고 `invalid_record`로 실패합니다.
평가 레코드의 크기 제한은 256 KiB 그대로입니다.

현재 writer는 일반, 수동, 기계 채널 모두에 `static-assessment-v7`로 schema 11을 출력합니다.
schema 1-10 reader는 고정된 과거 기록입니다. `static-assessment-v1`의 schema 1–4와 명시된
`static-assessment-v2` 또는 `static-assessment-v3` 리비전의 schema 5-7, `static-assessment-v4`의 schema 8,
`static-assessment-v5`의 schema 9, `static-assessment-v6`의 schema 10을 계속 읽습니다.
두 root 정책 ID는 schema 5-7에서는 v3로, schema 8에서는 v4로, schema 9에서는 v5로, schema 10에서는 v6로,
schema 11에서는 v7로 허용하며 v2 레코드를 다시 쓰지 않습니다. v3 schema는 일반 root 참조 정책 레인 두 개,
`codex-binding-root-window-v1`과 `claude-binding-root-window-v1`을 추가합니다. 과거 규칙 리비전은
`codex-ordinary-root-window-v1`과 `claude-ordinary-root-window-v1`입니다. 현재 schema 11 Codex writer는
`codex-ordinary-root-window-v6`를 사용하며 고정된 Codex v1, v2, v3, v4, v5 레코드는 과거 규칙을 유지하고 다시 표시하지 않습니다.
이전 schema는 v2, v3, v4, v5, v6 규칙을 허용하지 않습니다. 각 레인은 root만
다룹니다. link, collect, restart만 있고 `exact_only:false`, 깊이 0, 멤버 하나이며 launch, resume,
family 레인은 없습니다. 이 유한 정책 레인은 정확 admission 레인과 다릅니다. 정적 선택은 활성화
상태를 읽지 않고, 기존 레인의 `exact_only`를 해제하지 않으며, 릴리스를 사용 가능하게 만들지
않습니다. 정책 레인의 `selected_window`는 선택만 설명합니다. 기존 레인 값은 새 schema에서도 그대로입니다.
두 정책은 오프라인 검증용으로 구현되었으며, 일반 창(window) 수집은 별도 제품 활성화와 native
검증 전까지 비활성 상태입니다.

별도로 제공하는 Codex 패키지·설정은 검증된 root 자체 사용량이 아닌 `source_only` root
참조를 사용합니다. 별도 활성화가 있고 명시적으로 활성화된 고정 window 작업만 안정 버전
`0.163.0 < v < 0.181.0`에서 대상별 심층 적합성 검증보다 먼저 이 참조를 사용할 수 있습니다.
window 전용 대상의 정확 row는 추가하지 않습니다. 이 제한적 예외는 자식, 정확 지원, 상한 변경,
승격을 포함하지 않으며 이들은 심층 검증 gate를 유지합니다. 필수 계약 실패·모순·권한 철회·
비호환 버전은 계속 관측을 중단합니다. 구현 제공, 설치나 정적 선택은 활성화나 native 검증을
충족하지 않습니다. [ADR 013](../decisions/013-forward-version-compatibility.md#codex-root-reference-exception)과
[canonical 검증 경계](../../.claude/skills/tool-version-update/references/verification.md#closed-codex-root-reference-boundary)를 참고하세요.

window pin 검증은 별도 `ordinary_window_execution_pins` kind와 자체 namespace의 schema 1,
`pin_scheme_revision: ordinary-window-execution-v1`을 사용합니다.
`snapshotWindowPins` / `assertWindowPins`는 코드 소유 Codex·Claude raw producer, 선택 skill,
instrument 입력, source/build 트리, 일치하는 built 사본, runtime·package·lock을 source와
built 선택별로 독립 고정합니다. packet은 runner나 실행·활성화 승인이 아니며 기존 정확 pin
함수와 approval schema 1의 의미는 그대로입니다. 검증으로 native·target·backend 실행,
새 예산, publisher·variant 변경, 상한 갱신이나 후속 레코드를 만들지 않습니다.

## 승격 레코드

추가 revision-1 kind 세 가지가 이식 가능한 승격 메타데이터를 표현합니다.
`promotion_proposal`, `promotion_validation`, `promotion_decision`은 엄격한 재귀
schema, canonical JSON, SHA-256 ID, 256 KiB 제한과 불변 게시를 사용합니다.
폴더는 `promotion-proposals/`, `promotion-validations/`, `promotion-decisions/`입니다.
아래 두 명령만 proposal을 만들며, validation이나 decision을 만드는 명령은 없습니다.

세 종류 모두 권한을 부여하지 않습니다. decision 레코드는 외부 결정을 기술하며,
schema 유효성이 동의나 runtime 지원 변경을 확정하지 않습니다. 순수 gate reducer는
admission, qualification, 자식을 구분하고 unknown과 유예된 실제 증거를 유지하며
`ready_for_decision`에서 멈춥니다. `review_needed` 후속 레코드는 predecessor, grant,
mapping, descriptor, 미해결 발견 참조를 보존하며 권한을 철회하거나 복원할 수 없습니다.
별도로 버전을 관리하는 promotion-engine identity는 레코드와 reducer 의존성을 포함합니다.
difference-engine이나 평가 identity를 대체하지 않습니다.

## 승격 명령

두 명령 모두 오프라인에서 명시적으로 실행합니다. 각각 입력 목록 파일 하나를 읽고
레코드 루트 하나에 게시합니다.

```sh
node scripts/tool-update.mjs prepare-promotion --input "$inventory_file" --out "$out"
node scripts/tool-update.mjs reconcile-promotion --input "$inventory_file" --out "$out"
```

입력은 엄격한 revision-1 JSON envelope입니다. 실행이 읽을 수 있는 레코드를 content ID와
파일 참조로만 나열합니다. 명령은 탐색, 디렉터리 순회, latest pointer 추적을 하지 않으므로
결과는 주어진 목록에 대해서만 완전합니다. 한 번 실행에 참조 레코드 최대 256개, lineage
간선 최대 256개를 받으며, 각 레코드는 256 KiB 제한을 유지합니다.

각 파일 참조는 `{"id":"<canonical SHA-256>","path":"<입력 파일>"}`입니다.
상대 경로는 입력 목록 파일의 디렉터리를 기준으로 해석합니다. 파싱한 레코드의 canonical
바이트에서 ID를 다시 계산하며, 파일명은 identity가 아닙니다. 입력 목록 파일도 256 KiB로
제한합니다. 두 envelope 모두 알 수 없는 필드를 거부합니다.

| Envelope | 필수 필드 |
| --- | --- |
| 준비 | `schema_version:1`, `kind:"promotion_preparation"`, `selection_reason`, `selection_reference`, `scope`, `requested_grants`, `candidate`, `observation`, `assessments`, `jobs`, `judgments`, `descriptor`, `registry`, `ledger`, `decision_payload`, `mappings`, `predecessor_proposals`, `gate_matrix`, `required_validation` |
| 조정 | `schema_version:1`, `kind:"promotion_reconciliation"`, `judgments`, `proposals`, `decisions`, `descriptors`, `mappings`, `successors` |

준비의 candidate, observation, descriptor, registry, ledger, decision payload는
단일 파일 참조이며, 나머지 레코드 입력은 파일 참조 배열입니다. assessment와 job은 각각
하나 이상 필요합니다. registry는 제공된 registry 배열이며, ledger는 버전이 있는 결과
ledger 형식을 유지합니다. decision payload는 `promotion_decision` 필드 중
`registry_before_digest`, `effective_projection_digest`를 제외한 형태이며, 미리보기에만
읽고 게시하지 않습니다. `scope`, gate, grant, validation class는 승격 레코드 schema를
사용합니다. `predecessor_proposals`는 미해결 발견을 우회해 ready proposal을 새로 만드는
대신 발견을 보존합니다. 조정의 여섯 입력 목록은 모두 파일 참조 배열이며, 해당 입력이
없으면 빈 배열을 씁니다.

coverage mapping은 `schema_version:1`, `kind:"promotion_coverage_mapping"`,
`original_lane`, `scope`, `descriptor_digest`, `review_reference`, `contracts`,
`facets`를 사용합니다. operation이나 topology를 확장할 수 없습니다. descriptor successor는
`schema_version:1`, `kind:"promotion_descriptor_successor"`,
`predecessor_descriptor_digest`, `successor_descriptor_digest`,
`predecessor_proposal_id`, `successor_proposal_id`, `coverage_mapping_ids`,
`review_reference`를 사용합니다. 두 정의 모두 content ID와 엄격한 schema를 가지며,
review 참조는 외부 검토를 기술할 뿐 기계 승인이 아닙니다.

- `prepare-promotion`은 제공된 후보, 관측, 평가, 작업, 판단 레코드와 대기 descriptor,
  registry와 ledger 상태, 제공된 decision 미리보기 payload, 범위가 정해진 증명 입력을
  연결합니다. 승격 gate reducer가 proposal 상태를 도출하며 `ready_for_decision`을 넘지
  않습니다. descriptor, registry-before, proposed-projection 다이제스트는 그 미리보기
  payload로 기존 descriptor·ledger 다이제스트 함수가 계산합니다. 다른 레인의 증명은
  인정하지 않습니다.
- `reconcile-promotion`은 제공된 proposal·decision 체인, 검토된 레인 coverage mapping,
  검토된 같은 대상 descriptor 후속을 검증합니다. 그 mapping과 후속만 따라가고 원래 증거
  레인 ID를 유지하며, 영향받는 겹침마다 `review_needed` 후속을 게시합니다. 미해결 발견은
  그대로 이어집니다. stale이나 unknown 판단, 검토된 해소가 없는 이후의 unaffected 판단은
  발견을 지우지 못합니다. 아무것과도 맞지 않는 제공 ID는 unused로 보고합니다. 잘못된
  revision, 누락된 predecessor, 순환, 충돌하는 mapping은 게시 전에 실패하며, 같은 입력은
  같은 결과를 냅니다.

각 실행은 고정 JSON 상태 한 줄을 출력합니다. 결과물은 권한이 없는 불변
`promotion_proposal`뿐입니다. 두 명령 모두 validation이나 decision을 쓰지 않고, runtime
지원을 바꾸지 않으며, registry, ledger, 기준선을 수정하지 않습니다. 네트워크, 데이터베이스,
native, 벤더 바이너리, 설정, 세션에 접근하지 않습니다.

준비는 `promotion_prepared`와 `proposal_id`를 반환합니다. 조정은 `promotion_reconciled`,
정렬된 `proposal_ids`, 선언된 `input_ids`, 명시적인 `unused_ids`를 반환합니다.
identity 불일치, mapping 충돌, 잘못된 lineage는 각각 `promotion_identity_mismatch`,
`promotion_mapping_conflict`, `promotion_lineage_invalid`로 exit 2를 반환하며,
잘못된 schema는 `invalid_record`를 사용합니다.

## 승격 지원 상태

승격 레코드, 명령, effective projection, denial Store, 승격 payload-only 번들은 오프라인
인프라입니다. 오프라인 완료는 운영 지원이 아닙니다.

- 실제 승격 descriptor나 grant는 없습니다. `src/core/tool-version-promotions.json`에는
  권한을 주는 decision이 없고, 생성된 support matrix에도 승격 descriptor가 없습니다. 실제
  grant가 생기기 전까지 모든 승격 경로는 사용할 수 없습니다.
- 출시 전 게이트 R0~R7은 보류 상태입니다. 선택, 실제 바이너리 적합성, native와 backend
  시험, 실제 세션 검토, 구체적 decision, 제품 활성화, 배포가 여기에 속합니다. 어느 것도
  실행되거나 승인되지 않았습니다.
- grant는 앞으로만 적용되며 정확한 product, version, source, route, operation,
  topology, platform, runtime 범위에 묶입니다. 과거를 재qualification하거나, 관측하지
  않은 구간을 backfill하거나, 이전 관측의 trust를 바꾸지 않습니다.
- root grant는 자식을 읽거나 등록할 수 없습니다. 정확한 자식 범위마다 별도 grant가 필요합니다.
- grant는 과거 이벤트와 snapshot 바이트, Codex 0.163.0과 Claude 2.1.306 기본값, 저장된
  선택, settings hash, assignment, protocol, 가격을 바꾸지 않습니다. 은퇴하거나 철회된
  저장 정확 선택은 거부되며 기본값으로 대체되지 않습니다.
- 설치된 승격 사본은 payload-only로 남고 현재 grant 없이는 native 접근을 하지 않습니다.
  stale 상태의 read-capable legacy 등록이 있으면 승격 흐름은 실행 전에 거부합니다.
- `reconcile-promotion`은 권한이 없는 `review_needed` 후속만 게시합니다. 권한을 승인,
  철회, 복원하지 않으며 registry, ledger, Store를 수정하지 않습니다.
- cap, Codex 0.166.0 예외, workflow 버전 선택, 가격, 활성화는 그대로입니다. 이 인프라는
  새 버전 지원을 주장하지 않습니다.

## 기계 차이 판단 레코드

별도 schema-1 kind 세 가지로 기계의 주장을 표현합니다. `difference_job`은 후보, 관측,
레인, null을 허용하는 기준선, 파서 기준, 목록, 고정 정책을 연결합니다.
`difference_evidence`는 유한한 방법, 양 끝의 해시, 구조화된 발견을 연결하며,
`difference_judgment`는 필수 facet과 비교를 소비 계약 여덟 그룹으로 축약합니다.
엄격한 재귀 schema, 256 KiB 제한, canonical JSON, SHA-256 ID, 덮어쓰기 없는 게시를
유지합니다. 폴더는 `difference-jobs/`, `difference-evidence/`, `difference-judgments/`입니다.
본문, 자유 텍스트, URL, 로컬 경로, 승인 필드는 거부합니다. 엔진 identity는 평가
source digest와 별도로 명시적인 버전 파일 목록을 사용합니다.

기준선과 대상이 같아도 기준선 및 파서 기준의 인접 간선과 누적 파서 비교가 필요합니다.
누락되거나 오래되거나 불완전한 증명은 unknown이며, 적용 가능한 확정 모순은 통과한
fixture보다 우선합니다. 소스 해시 변경만으로 영향을 확정하지 않습니다.
창이 닫힌 상태에서 native/backend/실제 세션 검증은 대기로 남습니다. 정적 작업은
build/native/artifact 다이제스트에 `not_applicable`과 null을 사용합니다. 이 보수적 map에서는
필수 native/backend facet이 없는 Codex 그룹만 완전한 불변 client-source 증명으로
`ready_for_scoped_review`가 될 수 있습니다. Claude 문서나 합성 replay만으로는 업스트림
동작의 불변성을 확정할 수 없습니다. 전체 레인의 운영 준비가 완료되지는 않습니다.
이 레코드는 권한을 부여하거나 수동 검토가 되지 않습니다. 아래 명령만 이 레코드를 만들고,
판단은 `assess --judgment`만 소비합니다.

Codex 소스 라이브러리는 주입된 transport, 작업에 고정된 commit과 정확한
`rust-v<version>` 태그, 코드가 소유한 경로만 사용합니다. Map v2는 직렬화, 생산자,
변환, hook, 호출 입력을 포함하는 전체 Cargo workspace, 설정, patch, vendored 입력의
tree identity를 비교합니다. 변경되거나 불완전한 closure는 unknown입니다.
저장소의 draft-07 설정 schema로 소비하는 model, effort, sandbox의 알려진
필드/type/enum 변경을 확인할 수 있지만, rollout, hook, 전체 그룹의 직렬화 계약이
불변임을 확정할 수는 없습니다. 호스트는 `api.github.com`뿐이며 같은 origin/resource의
수동 redirect만 허용합니다. 제한은 문서당 decoded 4 MiB, identity 재검증을 포함한
작업당 16 MiB, redirect 5회입니다. 서로 다른 필수 version/commit ref가 `n`개이면
Codex 응답 예산은 `min(8 + 24 * n, 1024)`, 기한은
`min(7500 + 22500 * n, 900000)`밀리초입니다. ref가 42개를 넘으면 상한 적용 전
허용량이 고정 응답 상한을 초과하므로 fetch 전에 `source_response_limit`로 실패합니다.
실패, 잘림, drift, 제한 소진은
부분 성공이 아닌 사용할 수 없는 증거가 됩니다.
재검증은 전체 40자리 16진 SHA를 사용하는 정확한 `/git/trees/<sha>`, `/git/blobs/<sha>`,
`/git/tags/<sha>` 경로와, 전체 SHA인 `ref` 쿼리만 있는 `/contents/<path>`만 건너뜁니다.
저장소 메타데이터, 태그 ref, 이름으로 지정한 ref와 분류되지 않은 경로는 계속 재검증합니다.
Codex 저장소 루트에 한해서 반복 get과 재검증은 `id`, `name`, `full_name`,
`owner.login`, `owner.id`, `fork`의 정규화된 투영을 비교합니다. 소비하는 identity가
바뀌면 계속 `source_identity_drift`로 실패하지만 `size` 같은 무관한 메타데이터와
JSON 공백 변경은 drift로 처리하지 않습니다. 잘못된 본문은 기존 실패 코드로 거부합니다.
Claude 저장소 메타데이터, ref, tag, commit, tree, blob, compare, release를 포함한
다른 모든 리소스는 원시 바이트 비교를 유지합니다. 조건부 304 처리, pin, 제한은
변경하지 않습니다. 루트 비교 다이제스트는 일시적인 값이며 기록된 원시 응답 receipt가
아닙니다. 차이 증거의 `from_content_hash`와 `to_content_hash`는 계속 소스 closure 또는
schema 투영을 식별합니다. 소비하는 입력과 작업 바인딩이 같으면 증거 바이트와 ID도
같습니다. Discovery 관측의 원시 receipt는 변경하지 않습니다. 공유 tree와 schema blob
SHA는 작업 안에서 재사용합니다. ref `n`개마다 객체가 다르면 현재 합성 closure는
최초 요청 `2 + 22 * n`회와 변경 가능한 리소스 재검증을 사용합니다(ref 5개는 기본
응답 128개·120초 허용량 안에 들어가며, ref당 증가는 측정 증가량보다 요청 2회를 더 두고
응답당 `120000 / 128`밀리초를 15분 상한까지 유지합니다). 실제 graph, tag chain,
redirect가 다르면 제한된 허용량을 소진할 수 있으며, 이 합성 수치는 실제 릴리스의
업스트림 graph를 측정한 결과가 아닙니다.
본문은 일시적으로만 보관하고 레코드에는
해시와 유한한 발견만 남깁니다. client-source identity는 패키징, native 실행, 전달,
backend 의미를 확정하지 않습니다.

Claude 문서 라이브러리는 같은 바이트/redirect 제한과 호스트를 사용하며 기존의 고정된
응답 128개, 120초 예산을 유지합니다. `anthropics/claude-code`를 인증하고,
정확한 `v<version>` 태그를 작업의 commit으로 확인한 뒤 고정된 `CHANGELOG.md` blob을 읽으며,
SHA 객체의 중복 재검증은 하지 않습니다. 변경 가능한 저장소 메타데이터, 태그 ref와 버전을
고정하지 않은 contents는 계속 재검증합니다.
비교 구간에 속한 정확한 버전 섹션만 검사합니다. 유한한 키워드 표는 해당 범위의 검사를
요구하며, 소비하는 보장을 위반하는 완전한 매핑 문장만 affected로 판단할 수 있습니다.
변경 언급이 없거나 문서가 없거나 지원하지 않는 형식이면 `unaffected`를 확정하지 않습니다.
버전 없는 문서는 참고 자료뿐입니다. receipt에 본문 해시, 가져온 시간, `release: null`,
`unversioned_doc`을 남기며 릴리스 증거의 본문 해시는 null이고 사용할 수 없는 상태입니다.
문서 호스트를 추가하지 않습니다.

합성 replay 라이브러리는 독립적인 수치·소유권 원장을 parser/provider 또는 합성 client 결과와
비교합니다. terminal replay, 부분 finality, 누락과 관측된 0의 차이를 보존합니다.
test/harness 및 fixture/input 해시는 engine digest와 별도로 연결합니다.
기존 Claude stub/oracle을 포함한 이 fixture는 실행하지 않은 릴리스를 시험하거나 backend
counter의 의미를 확정하지 않습니다. native, backend, 실제 세션 검증은 대기로 남습니다.
두 네트워크 라이브러리는 `collect-difference-evidence`만 호출합니다.

## 기계 차이 명령

이 명령들은 명시적으로 로컬에서만 실행합니다. 예약 실행이나 원격 workflow는 없습니다.
각 명령은 고정된 JSON 상태 줄을 한 줄 출력합니다.

```sh
node scripts/tool-update.mjs difference-job \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --route "<route>" --profile "<profile_id>" \
  --operation "<operation>" --topology "<topology>" \
  --out "$out"
node scripts/tool-update.mjs collect-difference-evidence \
  --job "$out/difference-jobs/$job_id.json" --out "$out"
node scripts/tool-update.mjs judge \
  --job "$out/difference-jobs/$job_id.json" \
  --evidence "$out/difference-evidence/$evidence_id.json" \
  --out "$out"
node scripts/tool-update.mjs assess \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --judgment "$out/difference-judgments/$judgment_id.json" \
  --out "$out"
```

- `difference-job`은 오프라인입니다. 후보와 관측 레코드, 레인 하나, 선택적 `--baseline`을 읽고,
  파서 기준은 인자가 아니라 코드에서 가져옵니다. 관측에 기준 버전의 고정 commit이 없으면
  parser base는 null, coverage는 불완전으로 남습니다. commit을 추측하거나 릴리스를 추가로
  가져오지 않습니다. `job_id`와 함께 `difference_job_created`를
  출력합니다.
- `collect-difference-evidence`는 네트워크에 접근하는 유일한 새 명령이며, 다른 하나는 기존
  `discover`입니다. 게시된 작업 하나를 읽고 위에서 설명한 제한된 수집기를 실행합니다.
  `evidence_ids`와 null을 허용하는 `failure`(고정된 제한 수집기 코드)를 담아
  `difference_evidence_created`를 출력합니다. 수집이 완료되면 0, 실패하면 2로 종료합니다.
- `judge`는 오프라인입니다. 작업 하나와 `--evidence` 레코드 여러 개를 읽고, 현재 identity를
  다시 계산해 `judgment_id`와 함께 `difference_judgment_created`를 출력합니다.
- `assess`는 기존 옵션과 함께 게시된 판단마다 `--judgment`를 한 번씩 받습니다. 참조된 작업은
  같은 레코드 루트의 `difference-jobs/<job_id>.json`에서 읽습니다. 레코드만 읽으며 네트워크,
  Store, 벤더 바이너리, 세션에 접근하지 않습니다.

형식이 잘못된 레코드, 지원하지 않는 revision, 그리고 후보, 관측, commit, 레인이 평가 입력과
맞지 않는 판단은 고정 상태와 종료 코드 2로 실패하며 아무것도 게시하지 않습니다. 동일한 재실행은
중복 제거되고, 같은 작업에 대한 서로 다른 판단 두 개는 거부됩니다.

### 평가 schema 7

schema 7은 고정된 과거 기록입니다. `--judgment`가 하나 이상이면 현재 writer는 이 필드를
schema 11으로 출력하며, schema 1-6 reader는 바뀌지 않습니다. schema 7은 정적·수동 투영 전체를
유지하고 다음을 추가합니다.

- 정렬된 최상위 `judgment_ids`와 `unused_judgment_ids`
- 수동 검토 필드와 분리된 레인별 자동 결과
- 비교별 결과. 작업 범위만 설명하며 릴리스 간선마다의 독립적인 영향 주장이 아닙니다.
- native, backend, 실제 세션 facet의 명시적인 검증 대기
- 수동 검토와 기계 판단이 다를 때의 충돌. 두 값을 모두 유지하며 어느 쪽도 다른 쪽을
  덮어쓰지 않습니다.

구조는 올바르지만 오래된 판단도 `assessment_created`를 냅니다. source digest, engine digest,
map revision, policy revision 중 하나가 현재와 다르면 자동 결과는 고정된 최신성 이유(`stale_source`,
`stale_engine`, `stale_map`, `stale_policy`)와 함께 `unknown`입니다. 기준선이 없거나, 기준선이 대상과 같거나,
파서 체인이 불완전하면 결과는 대기로 남습니다.

고정된 schema 7과 현재 schema-11 기계 채널은 모두 지원을 확정하지 않습니다. 기계 결과는 `contracts_unknown`, `exact_only`,
`upper_bound`, `minor_transition`, `no_window`, live `not_assessed` 필드, 적합성, 허용,
기본값 게이트를 닫지 않습니다. 지원, live, 허용, 기본값, 차단 결정을 쓰지 않으며 창 밖의
버전을 선택 가능하게 만들지 않습니다. `affected` 결과도 차단을 쓰지 않습니다.

## 계약 검토 레코드

계약 검토 레코드는 유지보수자의 수동 주장입니다. "이 레인과 이 릴리스 간선에서 소비하는 계약은
영향 없음(unaffected), 영향 있음(affected), 알 수 없음(unknown)이다"라는 내용입니다. 도구는
레코드의 형태와 관측된 릴리스 및 현재 소스와의 일치만 확인합니다. 검토가 실제로 이루어졌는지,
판단이 옳은지는 확인하지 않습니다. 레인이 `closed`라는 것은 제공된 주장이 모든 계약을
`unaffected`로 판단했다는 뜻일 뿐 지원이 아닙니다. 적합성, 회귀, 구현 검토, 허용, 기본값 승격은
`not_assessed`로 남습니다.

레코드는 엄격한 객체입니다. 자유 텍스트, 이름, 타임스탬프, 경로는 없습니다.

```json
{
  "schema_version": 1,
  "kind": "contract_review",
  "product": "codex",
  "route": "<route>",
  "profile_id": "<profile_id>",
  "operation": "<operation>",
  "topology": "<topology>",
  "contract_revision": "consumed-v1",
  "from": { "version": "<version>", "commit": "<40 hex>" },
  "to": { "version": "<version>", "commit": "<40 hex>" },
  "contracts": [
    { "contract_id": "identity_source_mapping", "judgment": "unaffected | affected | unknown" }
  ],
  "evidence_ids": ["<64 hex>"],
  "source_digest": "<64 hex>"
}
```

형태만 보여 주는 예입니다. `contracts`에는 소비 계약 여덟 개를 `consumedContracts` 순서대로 한 번씩
모두 적어야 하며, 예시는 항목 하나만 보여 줍니다. `evidence_ids`는 중복 없는 64자 16진수 ID를 정렬한
비어 있지 않은 목록입니다. `from.version`은 `to.version`보다 낮아야 합니다. `source_digest`는 검토한
기준이 된 평가의 소스 다이제스트입니다.

### 작업 순서

1. 릴리스 간선을 직접 검토하고 레코드 파일을 작성합니다.
2. 게시합니다.

   ```sh
   node scripts/tool-update.mjs record-review --input "$review_file" --out "$out"
   ```

   `{"status":"review_recorded","review_id":"<64 hex>"}`를 출력하며 파일은
   `reviews/<review_id>.json`에 저장됩니다.
3. 레코드마다 `--review "$out/reviews/<review_id>.json"`을 하나씩 붙여 `assess`를 실행합니다.
   옵션 순서는 결과에 영향을 주지 않습니다.

기준선이 이미 대상 버전을 다루는 경우(릴리스 간선이 없음)에는, 제공된 레코드가 `to.version`이 대상과
같고 현재 소스 다이제스트와 일치하며 여덟 계약을 모두 `unaffected`로 판단하고 그 검토 ID가 해당 기준선
행의 `evidence_ids`에 있을 때만 레인이 닫힙니다. 사람이 승인한 기준선이 묶지 않은 레인은 레코드
하나만으로 닫히지 않습니다. `baseline_missing` 레인은 무엇을 제공해도 `unknown`으로 남습니다.

### assess가 레코드를 적용하는 방식

현재 writer는 세 채널 모두에 `static-assessment-v7`로 `schema_version: 11`을 씁니다.

- **일반**(`--review`와 `--judgment` 모두 없음): `review_ids`, `unused_review_ids`와 레인의
  `selection_policy`를 생략합니다.
- **수동**(`--review` 하나 이상): 정렬된 `review_ids`, `unused_review_ids`와 각 레인의
  `selection_policy`를 포함합니다.
- **기계**(`--judgment` 하나 이상): `judgment_ids`, `unused_judgment_ids`와 함께
  `review_ids`와 `unused_review_ids`를 항상 포함합니다(`--review`가 없으면 둘 다 `[]`).
  레인의 `selection_policy`는 계속 `--review`가 제공된 경우에만 포함합니다.

소스 다이제스트를 포함해 입력이 바뀌면 바이트와 ID도 함께 바뀝니다.
고정된 schema 1–10 평가를 계속 읽을 수 있고 기존 레코드를 다시 쓰지 않습니다.

- 레코드는 레인 키, `contract_revision`, `from`·`to`의 버전과 커밋이 모두 관측과 일치하고
  `source_digest`가 현재 스냅샷 다이제스트와 같을 때만 레인 간선에 적용됩니다. 아니면 그 간선은
  `unknown`으로 남습니다.
- `source_digest`만 다르고 나머지가 모두 일치하면 간선은 `unknown`으로 남고 레인에
  `review_source_changed` 사유가 붙습니다. 오류가 아닙니다.
- `unused_review_ids`에는 평가에서 읽지 않은 레코드만 나열됩니다. 파서 비교 체인이 읽은 것도
  사용으로 셉니다. 간선이 없는 레인에서 기준선에 묶이지 않은 레코드라도 체인이 읽으면 이 목록에
  들어가지 않지만, 기준선 연결 없이는 `contracts_reviewed`가 `unknown`으로 남습니다.
- `review.contracts`는 구간 전체에서 계약별 최악값이며 우선순위는 `affected`, `unknown`,
  `unaffected` 순입니다. `contracts_reviewed`는 모든 계약이 `unaffected`일 때만 `closed`, 하나라도
  `affected`이면 `affected`(사유 `contracts_affected`), 그 밖에는 `unknown`입니다.
  `contracts_unknown`은 `closed`일 때만 제거합니다. `exact_only`, `no_window`, `minor_transition` 같은
  다른 사유는 모두 유지되며 실제 실행 필드, 다른 게이트, `review_sources`는 바뀌지 않습니다.
- `parser_comparison`은 파서 기준 버전에서 대상까지 일치하는 레코드가 끊김 없이 이어질 때만 `unknown`을
  벗어납니다. 모든 인접 릴리스와 양 끝 커밋이 관측에 고정되어 있어야 합니다. 파서 기준 버전이
  없거나 관측된 릴리스를 건너뛰거나 커밋 연결이 끊기면 비교는 `unknown`으로 남습니다.

## 검토 기준선

기준선은 선택 사항이며 사람이 직접 검토합니다. 없으면 탐색은 여전히 안정 헤드를 맞춰 보지만,
검토 범위는 `baseline_missing`으로 불완전하게 남습니다. 도구는 파서 기준 버전이나 현재 기본값에서
기준선을 추론하지 않습니다.

파일은 엄격한 객체입니다.

```json
{
  "schema_version": 1,
  "kind": "baseline",
  "rows": [
    {
      "product": "codex",
      "route": "<route>",
      "profile_id": "<profile_id>",
      "operation": "<operation>",
      "topology": "<topology>",
      "last_reviewed_version": "<version>",
      "contract_revision": "consumed-v1",
      "evidence_ids": ["<64 hex>"],
      "source_digest": "<64 hex>"
    }
  ]
}
```

이것은 형태일 뿐이며 그대로 쓸 수 있는 입력이 아닙니다. 모든 값은 실제로 사람이 검토한 기록에서
와야 합니다. 실제로 검토한 릴리스, 그 검토의 증거 ID, 검토한 소스의 다이제스트가 그것입니다.
`evidence_ids`는 중복 없는 64자 16진수 ID로 된 비어 있지 않은 목록이어야 합니다. 중복 키, 알 수
없는 키, 잘못된 행은 `invalid_baseline`으로 거부됩니다. 대상보다 새 버전은 `baseline_ahead`로
실패합니다. 어느 명령도 기준선을 갱신하지 않습니다.

## 상태 코드와 종료 동작

모든 실행은 고정 코드와 안전한 ID만 담은 JSON 상태 줄을 정확히 한 줄 출력합니다. 버전은 정규화된
형태로 나올 수 있습니다. 원본 응답 본문, 오류 메시지, 로컬 경로는 출력하지 않습니다.

| 종료 | 상태 | 의미 |
| --- | --- | --- |
| 0 | `metadata_reconciled` | 탐색이 끝나고 후보를 씀 |
| 0 | `event_log_verified` | 두 이벤트 레인이 로컬 파일 또는 앵커 모드 검증을 통과함 |
| 0 | `anchored_transition_complete` | 운영 저장소가 전환되고 첫 앵커의 확인을 기록함 |
| 0 | `anchors_synchronized` | 앵커 대조를 마쳤으며 확인 대기 중인 앵커가 없음 |
| 2 | `quota_exceeded` | 이 제품은 해당 UTC 날짜에 이미 탐색을 시도했음 |
| 2 | `concurrent_run_active` | 실행 중인 작업이 로컬 탐색 잠금을 보유하거나 중단된 실행의 잠금이 남아 있음 |
| 2 | `anchor_integrity_failed` | 이벤트 로그 또는 앵커의 무결성을 확인할 수 없어 두 레인 모두 중단함 |
| 2 | `already_anchored` | 이미 전환한 저장소는 다시 전환할 수 없음 |
| 2 | `anchor_pending` | 이전 이벤트의 앵커 확인이 필요해 탐색이 메타데이터를 가져오지 않음 |
| 2 | `anchor_rollback`, `anchor_divergence`, `acknowledged_anchor_missing` | 원격과 로컬 앵커 증거가 일치하지 않음. `sync-anchors`는 두 레인의 중단 상태를 영구 기록하며, 앵커 모드의 `verify-event-log`는 중단 상태를 기록하지 않고 같은 실패 코드를 반환함 |
| 2 | `clock_skew_exceeded` | GitHub HTTP 시각과 로컬 시각의 차이가 60초를 초과함 |
| 0 | `assessment_created` | 정적 평가를 씀 |
| 0 | `review_recorded` | 계약 검토 레코드를 게시함 |
| 0 | `difference_job_created` | 차이 작업을 게시함 |
| 0 | `difference_evidence_created` | 증거 수집을 마치고 게시함(`failure`는 `null`) |
| 0 | `difference_judgment_created` | 차이 판단을 게시함 |
| 0 | `promotion_prepared` | 승격 제안을 게시함 |
| 0 | `promotion_reconciled` | 승격 조정 제안을 게시함 |
| 2 | `difference_evidence_created` | 수집 실패. `failure`에 고정 수집기 코드가 담김 |
| 2 | `release_mismatch` | GitHub와 npm 안정 헤드, 또는 npm `latest`와 안정 최댓값이 다름 |
| 2 | `discovery_incomplete` | 선택한 릴리스 누락, 예산 소진, 재검증 중 변경 |
| 2 | `metadata_conflict` | 릴리스 식별, 태그 해석, 무결성이 서로 충돌 |
| 2 | `invalid_arguments` | 알 수 없는 명령 또는 누락된 옵션 |
| 2 | `unsupported_node` | npm 진입점에는 Node 24 또는 26이 필요함 |
| 2 | `invalid_record`, `record_too_large`, `record_conflict`, `record_read_failed`, `record_write_failed`, `unsafe_output` | 로컬 레코드 입력 또는 저장 실패 |
| 2 | `invalid_baseline`, `baseline_ahead` | 기준선 거부 |
| 2 | `invalid_review` | 검토 레코드가 잘못되었거나 고정 규칙을 어김 |
| 2 | `review_conflict` | 서로 다른 두 레코드가 같은 레인과 릴리스 간선을 다룸 |
| 2 | `review_commit_conflict` | 레코드의 커밋이 해당 버전의 관측 커밋과 다름 |
| 2 | `difference_identity_mismatch`, `difference_job_mismatch` | 판단 또는 증거가 참조한 작업이나 평가 입력과 맞지 않음 |
| 2 | `difference_judgment_conflict` | 같은 작업을 참조하는 서로 다른 판단 |
| 2 | `promotion_identity_mismatch`, `promotion_mapping_conflict`, `promotion_lineage_invalid` | 승격 입력의 식별자, 매핑 또는 선행 계보가 맞지 않음 |
| 2 | `source_snapshot_unavailable`, `source_scope_changed`, `source_drift`, `observation_mismatch` | 소스 투영 실패, 검토된 범위 변경, 또는 입력이 서로 맞지 않음 |
| 0 | `notification_delivered` | 비공개 이슈에서 투영된 알림 댓글을 받음 |
| 0 | `delivery_confirmed` | 고정된 사람이 유효한 전달 테스트 답글을 남김 |
| 2 | `delivery_pending` | 유효한 전달 테스트 답글을 찾지 못함 |
| 2 | `invalid_destination` | 대상 레코드가 거부됨 |
| 2 | `destination_not_private`, `destination_drift` | 대상이 비공개가 아니거나 고정된 식별 정보와 맞지 않음 |
| 2 | `projection_rejected` | 카드, 정확한 앵커 바이트, 또는 전달 테스트 입력이 투영 검사를 통과하지 못함 |
| 2 | `auth_token_invalid` | 전용 운영 토큰이 없거나 형식이 잘못되었거나 두 앵커 역할에서 재사용함 |
| 2 | `delivery_failed` | 제한이 적용된 GitHub 요청 또는 응답이 검사를 통과하지 못함 |
| 2 | `internal_error` | 예기치 않은 로컬 실패이며 원문 예외는 출력하지 않음 |

`discover`에서 대상보다 새 기준선은 실패 관측의 reasons에 `baseline_ahead`로 남고, stdout은
`discovery_incomplete`를 보고합니다. `assess`는 `baseline_ahead`를 직접 반환합니다.

원인을 고친 뒤 다시 실행하세요. 레코드를 손으로 고치지 마세요.

## P2a 오프라인 제어 계층

P2a는 앵커 모드의 격리된 합성 SQLite WAL 저장소, 가짜 시계와 GitHub 수신부,
주입된 실행 및 herdr 디스패처를 사용합니다. 운영 탐색이나 알림 명령에는 연결하지
않습니다. P2a는 운영 저장소나 해당 저장소의 앵커 모드를 변경하지 않습니다.

D7 주체 구성의 대상은 macOS arm64(`Mac16,10`)입니다. `hd-policy`는 저장소와
읽기 전용 GitHub 포트를 소유합니다. `hd-delivery`는 쓰기 포트를 보유하며 Policy의
지시가 있을 때만 게시합니다. `hd-agent`는 해당 자격 증명이나 저장소 접근 권한 없이
단계를 요청합니다. `hd-reviewer`는 독립 검토 채널에만 씁니다. 검토 레코드는 클레임,
세대, 정확한 트리, 기준 커밋과 증거에 묶입니다. 구현자 계열은 `openai`, 검토자
계열은 구현자와 다른 `anthropic`으로 고정합니다.
`hd-runner-codex`와 `hd-runner-claude`는 분리되어 있으며 실행하지 않을 때는
자격 증명을 보유하지 않습니다. P2a는 이 OS 계정을 생성하지 않습니다.

Policy는 형식이 정해진 승인을 `scope-v2` 실행 허가에 묶습니다. 클레임을 만들 때
최대 지출액을 예약합니다. 실행기는 일회용 실행 의도를 기록하고 해당 앵커의 확인을
기다립니다. 실제 실행 전 마감, 범위, 예산을 다시 검사하며 R3에서는 월 누계(MTD)
관측이 30분 이내인지도 확인합니다. 실행 영수증은 별도 트랜잭션으로 기록합니다.
영수증 없이 실행되었을 가능성이 있으면 Policy는 자동으로 재실행하거나 예약을
해제하지 않습니다. 앵커 불일치나 롤백이 감지되면 두 레인 모두 중단합니다.

후보가 교체되면 이전 세대의 승인, 대기 작업, 완료 결과는 다음 세대로 넘어가지
않습니다. R3를 클레임하면 증거의 독립 검토가 끝나거나 비성공 종료
(`not_launched`, `expired`, `failed`, `changes_requested`)에 이를 때까지 세대를 고정합니다.
`main`이 변경되면 지출 기록은 보존하고 영향을 받은 증거를 과거 증거로 표시합니다.
상태를 보관하지 않는 Supervisor는 자동 업데이트를 끈 headless Claude Code
`2.1.340`(`claude-opus-5-5`)에 고정되며, P2a에서는 이를 모의 실행합니다.
제한된 호출마다 `model_context` 투영만 읽고 형식이 정해진 요청 하나를 보냅니다.
오프라인 수정 또는 검토 작업의 디스패치는 Policy만 승인할 수 있습니다.

중단 경계는 **로컬 제안만**입니다. 푸시, PR, 실제 GitHub 쓰기, 실제 실행 또는
벤더 시험, 지원이나 허용 주장은 하지 않습니다.

## P2c 앵커 모드 전환

전환 승인을 받기 전에 D4 비공개 운영 저장소와 열린 이슈, 해당 숫자 ID와 전용 App의
`anchor_author_id`를 고정한 대상 레코드, 승인된 P2a 합성 앵커 증거를 갖추세요.
Policy의 GET 요청에는 `HARNESS_DELTA_OPS_READ_TOKEN`을, Delivery의 앵커 POST 요청에는
별도의 `HARNESS_DELTA_OPS_WRITE_TOKEN`을 설정하세요. 일반 GitHub 자격 증명으로 대체하지 않습니다.

```sh
npm run --silent tool-update:transition-anchored -- --state-db "$state_db" --anchor-file "$anchor_file" --destination "$dest"
npm run --silent tool-update:sync-anchors -- --state-db "$state_db" --destination "$dest"
node scripts/tool-update-command.mjs verify-event-log --state-db "$state_db" --destination "$dest"
```

`transition-to-anchored`는 되돌릴 수 없습니다. SQLite를 업그레이드하기 전에 로컬 앵커
파일을 봉인합니다. 기존 이벤트 해시를 보존하고 두 레인에 전환 이벤트와 대기 앵커를
기록하며 일일 탐색 할당량을 사용하지 않습니다. 봉인된 파일을 보존하세요. 이 파일은
전환 전 DB 백업이 로컬 검증을 통과하지 못하게 합니다. 봉인 후 업그레이드 전에
전환이 중단되면 같은 고정 대상으로 다시 시도하세요. 프로세스가 강제 종료되었다면
먼저 기존 중단 잠금 복구 절차를 따르세요.

`scheduled-discover`는 이벤트와 대기 앵커를 한 트랜잭션에 기록하며 운영 토큰을 사용하지
않습니다. 전환 후 두 탐색 일정에서 `--anchor-file` 인자를 제거하되 봉인된 파일 자체는
보존하세요. `codex`와 `claude_code`의 일일 탐색 시각을 다르게 설정하세요. 각 탐색이
끝난 뒤 다음 탐색이 시작되기 전에 `sync-anchors`를 실행하세요. 두 레인은
`anchor_pending` 조건을 공유합니다. 어느 레인이든 미확인 앵커가 하나라도 있으면
두 레인 모두 업스트림 메타데이터를 가져오기 전에 차단됩니다. `anchor_pending`이
반환되면 다시 탐색하기 전에 `sync-anchors`를 실행하세요.

`sync-anchors`는 게시하기 전에 비공개 대상, GitHub 시각, 고정된 App의 댓글을 확인합니다.
게시 후 로컬 확인 기록이 남지 않았다면 다시 게시하지 않고 확인만 기록합니다. 앵커 모드의
`verify-event-log`는 읽기 전용이며 읽기 토큰만 사용합니다. 두 명령은 16 MiB 예산 안에서
이슈 댓글을 최대 1,000개(페이지당 100개, 최대 10페이지) 검사합니다. 한도에 도달하기
전에 이후 단계에서 이슈 교체를 계획하세요. 앵커 명령이 성공하면 댓글 내용 없이
`secret_incident_detected` 불리언만 제공합니다. 차단 실패 응답은 상태 코드만 반환하며
이 플래그를 포함하지 않습니다.

탐색은 운영 이슈를 읽지 않으므로 이미 앵커 확인을 마친 과거 앵커 모드 DB가 복원되어도
이벤트 하나를 추가하기 전에는 감지할 수 없습니다. 다음 `sync-anchors`가 불일치를 감지해
두 레인을 중단합니다. 새 이벤트가 롤백된 순번을 채우면 `anchor_divergence`, 원격 앵커가
여전히 앞서 있으면 `anchor_rollback`을 반환합니다. 이미 확인한 댓글이 누락된 경우에도
두 레인이 중단됩니다. 기록된 `stopped_reason`은 영구적입니다. 운영자에게 알리고
근본 원인을 조사하세요. DB를 직접 수정하지 마세요. 원인을 해결한 뒤에만 별도 전환
승인을 받아 새 저장소 또는 새 운영 이슈를 시작하세요.

중단 경계는 **앵커 모드 운영**입니다. 첫 실제 앵커 게시에는 별도 승인이 필요하며, 여기서는
실제 실행, 벤더 시험, 푸시, PR, 지원이나 허용 주장을 승인하지 않습니다.

## P2b 전달 게이트

전달 게이트는 Delivery가 제안을 병합해도 되는지 판단합니다. 정확한 head만 받아들입니다.
검토한 트리, base, head 커밋이 테스트와 검토 대상과 일치해야 하며, 새 푸시가 생기면
이전 판단은 무효가 됩니다. 테스트한 base는 브랜치 보호를 통해 서버가 강제해야 합니다.
로컬 확인만으로는 충족되지 않습니다.

PR 유형마다 별도의 경로 허용 목록이 있습니다. 제어 계층 모듈, 제어 계층 테스트
(`tests/tool-update-p<N>-*.test.ts`), CI 워크플로 파일은 `offline_proposal`에서 허용되지
않으므로, 제안이 자신을 판단하는 게이트를 바꿀 수 없습니다. `p<N>` 명명을 따르지 않는
기존 제어 계층 테스트 경로 세 개도 명시적으로 제외합니다.
`tests/tool-update-event-log.test.ts`, `tests/tool-update-ops-notification.test.ts`,
`tests/tool-update-scheduled-discovery.test.ts`입니다.

기본값은 보수적입니다. D11에 따라 오프라인 제안은 P3 전에 공개 PR을 열지 않습니다.
D12에 따라 브랜치 보호는 Admin 설정을 기다리며 자동 병합은 계속 차단됩니다. 여기서
게이트는 합성 오프라인 검사이며 실제 GitHub 쓰기를 하지 않습니다.

## P3a 키 없는 격리

P3a는 자격 증명 없이 시험이 실행될 격리 구성 요소를 만듭니다. `hd-runner-codex`와
`hd-runner-claude`는 분리되어 있고, 실행마다 별도의 비공개 루트를 받습니다.

macOS `pf` 규칙은 렌더링 전용입니다. 러너의 TCP는 loopback 프록시 포트로만 허용하고
UDP는 차단합니다. 렌더링만으로는 규칙이 적재되지 않으며 여기서는 `pfctl`, `sudo` 실행이나
OS 계정 변경을 하지 않습니다. 이 규칙은 ICMP와 ICMPv6를 다루지 않습니다. 호스트
활성화 전에 ICMP/ICMPv6 보완 통제를 호스트에 갖추고 검증해야 합니다. 이는 명시된
전제 조건이며 P3a가 수행한 일이 아닙니다.

실행마다 launcher가 `127.0.0.1`에 새 CONNECT 프록시를 소유합니다. 매니페스트의 목적지,
제한된 터널 수, 터널 마감 시간만 허용하며 실행 후 launcher가 닫습니다. 정리 증명은
프로세스 그룹 기반입니다. 실행한 프로세스 그룹이 사라졌음을 보여 줄 뿐, 같은 UID로
그룹을 벗어난 하위 프로세스가 멈췄음을 증명하지는 않습니다. 이 경우는 알려진 한계로
다루세요.

R2 프로브는 합성이며 백엔드가 거부되는 것을 기대합니다. 이어서 제한된 잔여물 검사가
실행 루트에서 자격 증명 형식에 맞는 값의 해시를 계산하고, 전달된 키의 SHA-256
다이제스트와 비교합니다. 원시 값은 저장하지 않고 크기와 파일 한도 안에서만 읽습니다.

정리 불확실성, 잔여물, 프록시 실패가 있으면 공유 호스트가 격리되어 두 레인이 모두
차단됩니다. 독립 `hd-reviewer`의 해제만 이를 풀 수 있습니다.

## P3b 자격 증명 시험 러너

P3b는 카드 승인을 받은 자격 증명 시험의 런타임을 추가합니다. 여기서는 합성 자격 증명,
loopback 대상, Node 하위 프로세스로만 구현하고 테스트했습니다. Codex CLI `0.175.0`의 별도 격리 R3 시험은
일반 창 갱신의 근거이지 해당 버전의 정확 허용 근거가 아닙니다. 이 가이드는 실제 시험을 시작하는
명령을 제공하지 않으며, 실제 시험마다 호스트 활성화와 별도 승인이 필요합니다.

제품별 주기는 B0, R2, 독립 R2 검토, R3, 독립 R3 증거 검토입니다. B0을 획득하고, R2가
고정 기준 다이제스트를 충족하고, 다른 모델 계열의 `hd-reviewer`가 R2 증거를 승인하지
않으면 R3는 거부됩니다. 바인딩된 시험 실행기만 해당 단계를 실행하거나 증거를 기록할
수 있으며, 매 실행 전에 격리 상태를 확인합니다.

### 배치 브로커

각 자격 증명은 사람이 만들고, 입력하고, 폐기하고, 확인합니다(D3). 자동 발급과 자동
사용량 조회는 계속 차단됩니다. 브로커는 자격 증명을 레인 하나, 벤더 프로젝트, 카드에
묶고 다른 레인에서의 사용을 거부합니다. 원시 값은 메모리에만 두고, 신원 확인과 잔여물
검사에는 SHA-256 다이제스트만 보관합니다. 스냅숏, 영수증, 오류에는 원시 값이 포함되지
않습니다.

권한 단위는 카드 하나의 R3 배치입니다. 단계는 매니페스트 순서대로 실행됩니다(Codex는
`normal` 다음 `cache_repeat`). 이전 단계가 성공하고 그 로컬 정리 증명이 통과해야 다음
단계가 실행됩니다. 완료, 조기 중단, 실패, 만료, 포기 시 배치가 끝나고 비밀 참조를
버립니다. 조기 중단 뒤 이어 실행하려 하면 `batch_ended_no_continuation`으로 거부됩니다.

로컬 정리와 벤더 측 무효화는 별개입니다. 배치가 끝나면 사람이 `/done` 작업으로 무효화를
확인할 때까지 레인은 `vendor_invalidation_pending` 상태입니다. Claude Code OAuth(D5)에서
로컬 설정 디렉터리 삭제는 로컬 정리만 기록합니다. 다음 Claude 배치 전에 벤더 측 로그아웃
또는 폐기를 별도로 확인해야 합니다.

### 노출과 예산 게이트

각 R3 경로에는 레인, 경로, 카드, 범위 다이제스트, 매니페스트 다이제스트에 묶인 검토된
최대 노출 분석이 필요합니다. 상한은 두 종류의 한도를 합쳐 계산합니다. 첫째는 러너가
직접 강제하는 예방적 전송·프로세스 한도로, 목적지, 터널, 마감 시간, 실행 시간, 모델,
effort, 호출 횟수, 진행 중 요청 한도가 이에 해당합니다. 둘째는 러너가 강제할 수 없어
외부(예: 벤더 프로젝트나 게이트웨이)에서 강제하고 검토자가 증명하는 경로 하드 한도
두 가지, `max_request_starts_per_slot`과 `max_tokens_per_request`입니다. 두 한도는
분석의 `evidence_digest`, 즉 강제되고 있음을 보여 주는 검토된 증거의 다이제스트에
묶입니다. 증거가 바뀌면 다이제스트도 바뀌고 새 검토가 필요합니다. 카운터
중단, 토큰 중단, 지연되는 벤더 월간 한도는 관찰용입니다. 사용이 일어난 뒤 반응하므로
상한으로 쓸 수 없습니다. 달러 과금 경로에는 확인된 가격 기준, 알려진 과금 주체, 강제
가능한 벤더 한도도 필요합니다. 최악의 경우가 원장 예약이나 카드 승인 한도를 넘으면
월 잔액이 더 크더라도 분석이 거부됩니다.

$0 정산은 범위가 좁습니다. 깨끗한 R3 결과가 원장 예약을 $0으로 정산하는 것은 벤더에
닿을 수 없는 합성 loopback 경로뿐입니다. 아직 loopback이 아닌 경로는 허용되지 않습니다.
그런 경로를 허용하기 전에는, 그 경로의 깨끗한 자격 증명 클레임도 정산될 때까지 예약을
유지해야 합니다. 정산은 `reconcileTrialSettlement`를 통한 검토된 정산이나, 그 사용을
반영한 이후의 `/mtd` 관찰로 합니다. 정상 종료만으로는 지출이 0임을 증명하지 못합니다.

달러 과금 경로에서는 사람이 새 `/mtd` 관찰을 입력합니다(D9). 카드, 과금 주체, 통화가
일치해야 하고, `observed_at`이 댓글 시각보다 늦지 않아야 하며, 클레임 시점과 최종 실행
확인 시점 모두에서 30분 이내여야 합니다. 오래된 값은 B0나 R2를 반복하지 않고
`mtd_stale_recheck_required`를 반환합니다.
디스패치 의도를 기록한 뒤 관찰이 오래되면 기존 허가는 소비된 상태로 유지됩니다.
복구하려면 벤더 측 무효화, 새 관찰, 그리고 여전히 유효한 동일한 키 없는 증거에 묶인
새 R3 배치 승인이 필요합니다.

기본 D8 정책은 월 총 $10.00을 허용하며 전부 `codex` 몫이고 `claude_code`는 $0.00입니다.
레인마다 월 최대 R3 배치 4회, 합계 8회입니다. 제어 계층은 레인마다 시간당 최대 6번
기동하고 UTC 기준 하루 최대 200,000토큰을 허용합니다. 두 레인의 UTC 기준 일일
턴 합계는 20회까지입니다. Claude Code OAuth는 달러가 아닌 한도 안에서
실행됩니다. 지정된 구독 계정, 배치당 시나리오 2개와 실행 시간 10분, 월 4배치, 그리고
배치당 관찰용 50,000토큰 중단이 적용됩니다. 최악의 비용과 실행 횟수는 클레임 시점에
예약됩니다. 불확실한 결과는 정산될 때까지 기간이 바뀌어도 최악의 경우로 예약된 채
남습니다. 한도는 자동으로 늘지 않으며, 변경에는 별도 한도 카드와 사람의 병합이
필요합니다.

### 공유 호스트 격리

자격 증명 실행에는 원자적으로 쓰는 비공개 격리 상태 파일이 필요합니다. 런처는 자격
증명을 전달하기 전에 정리 대기 상태를 기록합니다. 정상 흐름에서는 해당 런처가 일치하는
정리 증거를 제시해야 대기 표시가 해제됩니다. 재시작으로는 해제되지 않습니다.

상태 파일은 `initializeQuarantineStateFile(stateFile)` helper로 오프라인에서 한 번
준비합니다. CLI 명령이 아닌 모듈 함수입니다. 현재 사용자가 소유하고 그룹·기타 쓰기
권한이 없는 디렉터리에 모드 `0600`으로 `{ quarantined: false }`를 씁니다. 상태 파일이나
잠금이 이미 있으면 거부합니다. 이후 매 읽기마다 파일과 상위 디렉터리를 확인합니다.
파일이 없거나, 손상되었거나, 유효하지 않거나, symlink이거나, 파일이나 상위 디렉터리의
소유자가 현재 사용자가 아니거나, 상위 디렉터리에 그룹·기타 쓰기 권한이 있으면
컨트롤러는 `quarantine_state_corrupt`로 차단 상태가 되어 두 레인을 모두 막습니다.
파일이 없다고 해서 "격리 아님"으로 보지 않습니다.

`quarantine_state_corrupt` 복구는 일반 검토자 해제가 아닌 사고 처리이며 운영자가
수행합니다.

1. 두 레인과 격리 상태를 쓸 수 있는 서비스를 중지합니다. 실행 중인 러너나 격리 상태에
   쓰는 프로세스가 없고, 마지막 정상 상태 이후 전달된 모든 자격 증명이 폐기되었는지
   확인합니다.
2. 사고 증거를 보존하고 상태 파일 디렉터리의 소유권과 권한을 바로잡은 뒤 손상된
   파일을 제거합니다. 중단된 쓰기로 `<stateFile>.lock`이 남았다면, 이를 아직 보유할
   수 있는 쓰기 프로세스가 없음을 확인한 뒤에만 운영자 권한으로 잠금을 제거합니다.
   잠금 파일이 오래됐다는 사실만으로는 제거할 수 없습니다.
3. 운영자 자신의 권한으로 `initializeQuarantineStateFile(stateFile)`을 실행해 새 파일을
   다시 준비합니다.
4. 원인, 1·2단계의 확인 내용, 재준비를 승인한 사람을 적은 사고 해제 검토 기록을
   남깁니다.

일반 `hd-reviewer` 해제는 이를 대신할 수 없으며, 읽을 수 있는 유효한 상태 파일에만
적용됩니다.

정리가 불확실하면 두 레인이 격리됩니다. 자격 증명 실행에서 생긴 격리를 해제하려면 서로
다른 두 가지가 필요합니다. 첫째, 영향받은 배치의 벤더 측 무효화가 그 배치에 묶인 사람의
`/done`으로 기록되었음을 Policy가 확인해야 합니다. 호출자가 키를 폐기했다고 스스로
주장하는 것은 인정되지 않습니다. 둘째, 독립 `hd-reviewer`가 해제를 승인해야 합니다.
Policy 확인 없는 검토는 `affected_key_revocation_unconfirmed`로 거부되므로, 유출된
`codex` 키는 확인이 기록될 때까지 `claude_code`도 계속 막습니다.

중단 경계는 **합성 런타임 전용**입니다. 호스트 활성화, 실제 벤더 시험, 실제 자격 증명,
지출, 푸시, PR, 지원이나 허용 주장은 없습니다.

## 한계

- 로컬 과거 소스 창(window)은 저장소의 선언입니다. 최신 업스트림 릴리스에 대한 주장이 아닙니다.
- 탐색 CLI 테스트는 합성 메타데이터를 씁니다. 이 테스트로 벤더 바이너리의 적합성을
  입증하거나 네이티브 실행을 승인할 수는 없습니다.
- 지원, 자격(qualification), 허용, 기본값 변경은 여전히 [개발 워크플로](workflow.md)와 제품
  요구사항을 따릅니다.
- 승인된 순서는 registry, 닫힌 일반 창, 차이 판단, 선택적 승격입니다. 이후의 native, 승격,
  게시 게이트는 모두 그대로 적용됩니다.

## 공식 메타데이터 계약

- [GitHub 최신 릴리스](https://docs.github.com/en/rest/releases/releases#get-the-latest-release)
- [GitHub 정확한 태그 릴리스](https://docs.github.com/en/rest/releases/releases#get-a-release-by-tag-name)
- [GitHub 정확한 참조](https://docs.github.com/en/rest/git/refs#get-a-reference)
- [npm 패키지 메타데이터](https://github.com/npm/registry/blob/main/docs/responses/package-metadata.md)
