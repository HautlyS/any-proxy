import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

let _workspaceDir: string | undefined

/**
 * Auto-detect workspace by checking (in order):
 * 1. ENV override (WORKSPACE_DIR or config.openhands.workspaceDir)
 * 2. Hardcoded candidate paths
 * 3. Current working directory (process.cwd()) — most reliable fallback
 */
export function detectWorkspace(): string {
  if (_workspaceDir) return _workspaceDir

  // 1. ENV override
  const envOverride = process.env.WORKSPACE_DIR
  if (envOverride && existsSync(envOverride)) {
    _workspaceDir = envOverride
    return _workspaceDir
  }

  // 2. Candidate paths
  const candidates = [
    process.env.WORKSPACE_DIR,
    '/home/ubuntu/any-proxy',
    '/home/ubuntu/EG-Maps',
    '/workspace',
  ].filter(Boolean) as string[]

  for (const dir of candidates) {
    if (dir && existsSync(dir)) {
      _workspaceDir = dir
      return _workspaceDir
    }
  }

  // 3. Fallback: cwd
  _workspaceDir = process.cwd()
  return _workspaceDir
}

export function getWorkspaceDir(): string {
  return detectWorkspace()
}

export interface ProjectInfo {
  name: string
  type: 'node' | 'python' | 'go' | 'rust' | 'unknown'
  hasSrc: boolean
  hasPackageJson: boolean
  hasTsconfig: boolean
  hasDockerfile: boolean
  hasDockerCompose: boolean
  hasTests: boolean
  hasDotEnv: boolean
  hasGitignore: boolean
  entryPoints: string[]
  topLevelDirs: string[]
  topLevelFiles: string[]
  workspaceDir: string
  isHostedElsewhere: boolean
}

export function detectProject(ws?: string): ProjectInfo {
  const dir = ws || getWorkspaceDir()

  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return createEmptyProject(dir)
  }

  const files = entries.filter(e => {
    try { return statSync(resolve(dir, e)).isFile() } catch { return false }
  })
  const dirs = entries.filter(e => {
    try { return statSync(resolve(dir, e)).isDirectory() } catch { return false }
  })

  const hasPackageJson = files.includes('package.json')
  const hasTsconfig = files.includes('tsconfig.json')
  const hasDockerfile = files.includes('Dockerfile')
  const hasDockerCompose = files.includes('docker-compose.yml')
  const hasSrc = dirs.includes('src')
  const hasTests = dirs.includes('tests') || dirs.includes('test') || dirs.includes('__tests__')
  const hasDotEnv = files.includes('.env')
  const hasGitignore = files.includes('.gitignore')

  let type: ProjectInfo['type'] = 'unknown'
  if (hasPackageJson) type = 'node'
  else if (files.includes('Cargo.toml')) type = 'rust'
  else if (files.includes('go.mod')) type = 'go'
  else if (files.includes('setup.py') || files.includes('pyproject.toml')) type = 'python'

  let name = 'unknown'
  if (hasPackageJson) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf-8'))
      name = pkg.name || name
    } catch {}
  }

  const entryPoints: string[] = []
  if (hasPackageJson) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf-8'))
      if (pkg.main) entryPoints.push(pkg.main)
      if (pkg.bin) {
        if (typeof pkg.bin === 'string') entryPoints.push(pkg.bin)
        else entryPoints.push(...Object.values(pkg.bin as Record<string, string>))
      }
    } catch {}
  }

  return {
    name, type, hasSrc, hasPackageJson, hasTsconfig,
    hasDockerfile, hasDockerCompose, hasTests, hasDotEnv, hasGitignore,
    entryPoints, topLevelDirs: dirs, topLevelFiles: files,
    workspaceDir: dir,
    isHostedElsewhere: dir !== process.cwd(),
  }
}

function createEmptyProject(dir: string): ProjectInfo {
  return {
    name: 'unknown', type: 'unknown',
    hasSrc: false, hasPackageJson: false, hasTsconfig: false,
    hasDockerfile: false, hasDockerCompose: false, hasTests: false,
    hasDotEnv: false, hasGitignore: false,
    entryPoints: [], topLevelDirs: [], topLevelFiles: [],
    workspaceDir: dir,
    isHostedElsewhere: dir !== process.cwd(),
  }
}

export function generateProjectContext(ws?: string): string {
  const project = detectProject(ws)
  const parts: string[] = []

  parts.push(`=== PROJECT CONTEXT ===`)
  parts.push(`Name: ${project.name}`)
  parts.push(`Type: ${project.type}`)
  parts.push(`Workspace (host): ${project.workspaceDir}`)
  parts.push(`Sandbox mapping: /workspace/project → ${project.workspaceDir}`)

  if (project.isHostedElsewhere) {
    parts.push(`\nIMPORTANT: The host workspace differs from sandbox cwd.`)
  }

  parts.push(`\n--- Project Structure ---`)
  parts.push(`src/${project.hasSrc ? '✓' : '✗'} | package.json${project.hasPackageJson ? '✓' : '✗'} | tsconfig${project.hasTsconfig ? '✓' : '✗'}`)
  parts.push(`Dockerfile${project.hasDockerfile ? '✓' : '✗'} | docker-compose${project.hasDockerCompose ? '✓' : '✗'} | tests${project.hasTests ? '✓' : '✗'}`)
  parts.push(`.env${project.hasDotEnv ? '✓' : '✗'} | .gitignore${project.hasGitignore ? '✓' : '✗'}`)

  if (project.topLevelDirs.length > 0) {
    parts.push(`\nDirectories: ${project.topLevelDirs.join(', ')}`)
  }

  // If this is a Node project with src/, list its subdirs
  if (project.hasSrc) {
    try {
      const srcEntries = readdirSync(resolve(project.workspaceDir, 'src'))
      const srcDirs = srcEntries.filter(e => {
        try { return statSync(resolve(project.workspaceDir, 'src', e)).isDirectory() } catch { return false }
      })
      const srcFiles = srcEntries.filter(e => {
        try { return statSync(resolve(project.workspaceDir, 'src', e)).isFile() } catch { return false }
      })
      if (srcDirs.length > 0) parts.push(`src/ subdirs: ${srcDirs.join(', ')}`)
      if (srcFiles.length > 0) parts.push(`src/ files: ${srcFiles.join(', ')}`)
    } catch {}
  }

  parts.push(`\n--- Recommended entry points for exploration ---`)
  if (project.hasPackageJson) parts.push(`  1. read package.json`)
  if (project.hasTsconfig) parts.push(`  2. read tsconfig.json`)
  if (project.hasSrc) parts.push(`  3. glob src/**/*`)
  parts.push(`  4. read src/index.ts (entry point)`)
  if (project.hasSrc) parts.push(`  5. explore src/providers/, src/routes/, src/services/, src/utils/`)

  return parts.join('\n')
}
