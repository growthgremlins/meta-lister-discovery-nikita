import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import ts from 'typescript';

/**
 * Release gate for compiled output. Production runs `node dist/...` after `npm ci --omit=dev`, so every import in
 * dist/ must be a Node built-in, a file inside dist/, or a package listed under "dependencies". Anything else (tsx,
 * vitest, a test helper, a devDependency) would crash on the VM. Runs on the dev PC only (uses TypeScript's scanner).
 */

export function importSpecifiers(source: string): string[] {
  return [...new Set(ts.preProcessFile(source, true, true).importedFiles.map((file) => file.fileName))];
}

export function runtimeDependencies(packageJsonPath: string): Set<string> {
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { dependencies?: Record<string, string> };
  return new Set(Object.keys(pkg.dependencies ?? {}));
}

function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

function jsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

/** One line per problem, for example "dist/worker/main.js: 'tsx' is not a runtime dependency". */
export function findForbiddenImports(distDir: string, allowedPackages: Set<string>): string[] {
  const root = path.resolve(distDir);
  const builtins = new Set(builtinModules);
  const problems: string[] = [];
  for (const file of jsFiles(root)) {
    const shown = path.relative(path.dirname(root), file).split(path.sep).join('/');
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('node:') || builtins.has(spec)) continue;
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec);
        if (!target.startsWith(root + path.sep)) problems.push(`${shown}: '${spec}' points outside dist/`);
        else if (!existsSync(target) || !statSync(target).isFile()) problems.push(`${shown}: '${spec}' does not exist in dist/`);
        continue;
      }
      if (!allowedPackages.has(packageName(spec))) problems.push(`${shown}: '${spec}' is not a runtime dependency`);
    }
  }
  return problems;
}
