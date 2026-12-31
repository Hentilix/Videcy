# Videcy Architecture Governance Progress

## Environment & Baseline

- **Repository**: `/home/henti/projects/Videcy` (`Hentilix/Videcy`)
- **Source Branch / Base SHA**: `main` @ `46ad6e8d61bbeb7f988cc36298b28ddc00ece8e4` (`46ad6e8`)
- **Source Working Tree**: Clean at start
- **Isolated Worktree**: `/home/henti/projects/Videcy-arch-gov-20261231`
- **Governance Branch**: `chore/arch-governance-20261231`
- **Toolchain**: Bun `1.5.0`, Go `1.27.5 linux/amd64`, `@mixmark-io/domino@2.3.0` (isolated in `/tmp/videcy-arch-gov-dom-20261231`)

### Baseline CI Matrix (`46ad6e8`)

| Check | Status | Notes |
| --- | --- | --- |
| `bun run typecheck` | PASS | 0 TypeScript errors |
| `bun test` | 781 pass / 2 fail (env path quirk) | 783 tests / 64 files. The 2 failures in `tests/lead-board.test.ts` (`short secrets...`, `numeric secrets...`) occur solely because `fixture()` uses `process.cwd()`, and the worktree directory name `Videcy-arch-gov-20261231` contains digits `"1"` and `"2"` which collide with the tests' single-digit secrets `"1"` and `"2"` during `sessionDirectory(cwd)` secret scanning. Logged as `GOV-07`. |
| `bun run build` | PASS | 12 JS chunks, `index` 169.76 kB + `vendor-react` 223.08 kB (< 500,000 B budget) |
| `bun run scripts/workbench-verify.ts` | PASS | All Domino UI + SSE verification scenarios passed |
| `desktop`: `go test -race ./...` + `go vet ./...` + `GOOS=windows go vet ./...` | PASS | `ok github.com/Hentilix/videcy/desktop` |
| `bun run package:windows` + archive SHA256 verify | PASS | `jsChunks: 12`, `entryBytes: 392840` (< 500,000 B), `videcy-win-x64.zip` & `SHA256SUMS.txt` verified, no `node_modules` |

---

## Completed Batches

_(Batches will be logged here as they are verified and committed.)_
