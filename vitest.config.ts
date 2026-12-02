import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Exclude local agent/git worktrees under `.dsh/` so running `pnpm test`
    // never executes duplicate test suites from checked-out PR worktrees.
    exclude: [...configDefaults.exclude, '.dsh/**'],
  },
})
