import { createHash } from 'node:crypto';
import { Unzip, UnzipInflate } from 'fflate';
import { parse } from 'smol-toml';
import { canonical, gitSha, safePath, sha256 } from '../../kernel/values.ts';
import { requireThat } from '../../kernel/errors.ts';
import type { Batch } from './model.ts';
import type { Project } from '../contracts/project.ts';
import type { Run } from '../ci/model.ts';

interface PreparedContext {
  batchId: string;
  repositoryId: number;
  baseSha: string;
  policyRevision: string;
  runId: number;
  runAttempt: number;
  files: {
    path: string;
    beforeBlob: string | null;
    content: string;
    sha256: string;
  }[];
}
interface MissingRuntimeProfile {
  package: string;
  version: string;
  variant: string;
  target: string;
}
export type Prepared = PreparedContext &
  (
    | { schema: 1; defaultsBefore: unknown }
    | { schema: 2; missingRuntimeProfiles: MissingRuntimeProfile[] }
  );

export const catalogUpdateVersion = (version: string) =>
  version.length <= 64 && /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){1,3}$/.test(version);

export function preparationInputs(
  project: Project,
  batch: Batch,
): Record<string, string> {
  const common = {
    expected_sha: batch.baseSha,
    policy_revision: batch.policyRevision,
    batch_id: batch.id,
    package: batch.package,
  };
  if (project.preparationProtocol !== 'catalog-exact')
    return {
      ...common,
      profile: batch.profile,
      versions: JSON.stringify(batch.versions),
    };
  const [version] = batch.versions;
  requireThat(
    batch.versions.length === 1 &&
      version &&
      catalogUpdateVersion(version) &&
      /^[a-z][a-z0-9_]{0,63}$/.test(batch.package),
    'invalid-exact-catalog-update',
  );
  return { ...common, version };
}

export function runtimeProfileNotes(doc: Prepared): string {
  if (doc.schema !== 2 || !doc.missingRuntimeProfiles.length) return '';
  return (
    '\n\n### Runtime dependency review required before qualification\n\n' +
    'Review and update `security/runtime-dependencies.json` for:\n\n' +
    doc.missingRuntimeProfiles
      .map(
        (r) =>
          `- \`${r.package}\` / \`${r.version}\` / \`${r.variant}\` / \`${r.target}\``,
      )
      .join('\n')
  );
}
export const blobSha = (bytes: Buffer) =>
  createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');

export function unzipPrepared(bytes: Uint8Array): Buffer {
  const chunks: Uint8Array[] = [];
  let total = 0,
    entries = 0,
    ended = false;
  const unzip = new Unzip((file) => {
    entries++;
    requireThat(
      entries === 1 &&
        file.name === 'prepared.json' &&
        (file.originalSize === undefined ||
          file.originalSize <= 8 * 1024 * 1024),
      'unexpected-artifact-entry',
    );
    file.ondata = (error, chunk, final) => {
      requireThat(!error, 'invalid-artifact-zip');
      total += chunk.length;
      requireThat(total <= 8 * 1024 * 1024, 'artifact-expansion-limit');
      chunks.push(chunk);
      ended = final;
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 4096)
    unzip.push(
      bytes.subarray(offset, offset + 4096),
      offset + 4096 >= bytes.length,
    );
  requireThat(entries === 1 && ended, 'incomplete-artifact-zip');
  return Buffer.concat(chunks);
}

export function admitPrepared(
  doc: Prepared,
  batch: Batch,
  run: Run,
  repositoryId: number,
  project: Project,
  baseCatalog: Buffer,
) {
  requireThat(
    doc.schema === (project.preparationProtocol === 'catalog-exact' ? 2 : 1) &&
      doc.batchId === batch.id &&
      doc.repositoryId === repositoryId &&
      doc.baseSha === batch.baseSha &&
      doc.policyRevision === batch.policyRevision &&
      doc.runId === run.id &&
      doc.runAttempt === (run.run_attempt ?? 1),
    'prepared-context-mismatch',
  );
  gitSha(doc.baseSha);
  gitSha(doc.policyRevision);
  requireThat(
    run.repository.id === repositoryId &&
      run.head_repository.id === repositoryId &&
      run.head_sha === batch.baseSha &&
      run.event === 'workflow_dispatch' &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      run.path === '.github/workflows/' + project.preparationWorkflow,
    'untrusted-preparation-run',
  );
  if (doc.schema === 2)
    requireThat(
      run.head_branch === project.baseBranch,
      'catalog-preparation-must-run-on-base',
    );
  else
    requireThat(
      run.referenced_workflows?.some(
        (w) =>
          w.path ===
            'ryro-hq/ryro-bot/.github/workflows/prepare.yml@' +
              batch.policyRevision && w.sha === batch.policyRevision,
      ),
      'unpinned-preparation-workflow',
    );
  requireThat(
    Array.isArray(doc.files) &&
      doc.files.length >= 1 &&
      doc.files.length <= 100,
    'invalid-prepared-file-count',
  );
  const paths = new Set<string>();
  let bytes = 0;
  for (const file of doc.files) {
    safePath(file.path);
    requireThat(!paths.has(file.path), 'duplicate-prepared-path');
    paths.add(file.path);
    requireThat(
      ['catalog.toml', 'Catalog.lock', 'Syrox.lock'].includes(file.path) ||
        (doc.schema === 2
          ? file.path === `recipes/packages/${batch.package}/releases.srx` ||
            file.path === `changes/${batch.package}-${batch.versions[0]}.json`
          : file.path.startsWith('recipes/packages/' + batch.package + '/') ||
            file.path.startsWith('changes/')),
      'prepared-path-outside-package',
    );
    requireThat(
      file.beforeBlob === null || /^[0-9a-f]{40}$/.test(file.beforeBlob),
      'invalid-before-blob',
    );
    requireThat(
      typeof file.content === 'string' &&
        file.content.length <= 6 * 1024 * 1024,
      'invalid-file-encoding',
    );
    const content = Buffer.from(file.content, 'base64');
    bytes += content.length;
    requireThat(
      (doc.schema === 1 || content.length <= 4 * 1024 * 1024) &&
        content.toString('base64') === file.content &&
        sha256(content) === file.sha256 &&
        bytes <= 6 * 1024 * 1024,
      'prepared-file-integrity',
    );
  }
  requireThat(
    paths.has('catalog.toml') &&
      paths.has('Catalog.lock') &&
      paths.has('Syrox.lock'),
    'missing-prepared-locks',
  );
  const catalog = doc.files.find((file) => file.path === 'catalog.toml');
  requireThat(
    catalog && catalog.beforeBlob === blobSha(baseCatalog),
    'base-file-mismatch',
  );
  const catalogTargets = verifyCatalogAddition(
    baseCatalog,
    Buffer.from(catalog.content, 'base64'),
    batch,
    project,
  );
  if (doc.schema === 2) {
    preparationInputs(project, batch);
    const changes = doc.files.find(
      (file) =>
        file.path === `changes/${batch.package}-${batch.versions[0]}.json`,
    );
    requireThat(changes?.beforeBlob === null, 'missing-signed-change-evidence');
    const evidence: {
      name?: unknown;
      version?: unknown;
      signing_authority?: { signing_key?: unknown };
      combinations?: { package?: Record<string, unknown> }[];
    } | null = JSON.parse(Buffer.from(changes.content, 'base64').toString());
    requireThat(
      evidence?.name === batch.package &&
        evidence.version === batch.versions[0] &&
        typeof evidence.signing_authority?.signing_key === 'string' &&
        /^[A-F0-9]{40}$/.test(evidence.signing_authority.signing_key) &&
        Array.isArray(evidence.combinations) &&
        evidence.combinations.length > 0 &&
        evidence.combinations.length <= project.limits.actionsMatrixRows,
      'invalid-signed-change-evidence',
    );
    const evidenceTargets = new Set<string>();
    for (const entry of evidence.combinations) {
      const selector = entry?.package;
      requireThat(
        selector?.name === batch.package &&
          selector.version === batch.versions[0] &&
          selector.variant === batch.profile &&
          typeof selector.system === 'string' &&
          /^[a-z0-9_-]{1,64}$/.test(selector.system) &&
          typeof selector.source_sha256 === 'string' &&
          /^[a-f0-9]{64}$/.test(selector.source_sha256) &&
          typeof selector.source_url === 'string' &&
          selector.source_url.startsWith('https://') &&
          typeof selector.signature_url === 'string' &&
          selector.signature_url.startsWith('https://') &&
          catalogTargets.has(selector.system) &&
          !evidenceTargets.has(selector.system),
        'invalid-signed-source-pins',
      );
      evidenceTargets.add(selector.system);
    }
    requireThat(
      evidenceTargets.size === catalogTargets.size,
      'incomplete-signed-source-pins',
    );
    requireThat(
      Array.isArray(doc.missingRuntimeProfiles) &&
        doc.missingRuntimeProfiles.length <= evidenceTargets.size,
      'invalid-missing-runtime-profiles',
    );
    const targets = new Set<string>();
    for (const row of doc.missingRuntimeProfiles) {
      requireThat(
        row &&
          row.package === batch.package &&
          row.version === batch.versions[0] &&
          row.variant === batch.profile &&
          typeof row.target === 'string' &&
          evidenceTargets.has(row.target) &&
          !targets.has(row.target),
        'invalid-missing-runtime-profile',
      );
      targets.add(row.target);
    }
  }
  return doc;
}

export function verifyCatalogAddition(
  beforeBytes: Buffer,
  afterBytes: Buffer,
  batch: Batch,
  project: Project,
) {
  requireThat(
    afterBytes.length <= project.limits.catalogBytes,
    'catalog-byte-limit',
  );
  type Catalog = {
    schema: number;
    releases: {
      name: string;
      version: string;
      combinations: { variant: string; system: string }[];
    }[];
    [key: string]: unknown;
  };
  const before = parse(beforeBytes.toString('utf8')) as unknown as Catalog,
    after = parse(afterBytes.toString('utf8')) as unknown as Catalog;
  requireThat(
    before.schema === 2 && after.schema === 2,
    'unsupported-catalog-schema',
  );
  const { releases: oldReleases, ...oldHeader } = before,
    { releases: newReleases, ...newHeader } = after;
  requireThat(
    canonical(oldHeader) === canonical(newHeader) &&
      Array.isArray(oldReleases) &&
      Array.isArray(newReleases),
    'defaults-or-channels-changed',
  );
  const old = new Map(
    oldReleases.map((r) => [canonical([r.name, r.version]), canonical(r)]),
  );
  const additions = new Map<string, unknown>();
  const addedTargets = new Set<string>();
  let combinations = 0;
  for (const row of newReleases) {
    requireThat(
      row && typeof row === 'object' && !Array.isArray(row),
      'invalid-catalog-release',
    );
    const key = canonical([row.name, row.version]);
    requireThat(!additions.has(key), 'duplicate-catalog-release');
    additions.set(key, row);
    requireThat(
      Array.isArray(row.combinations),
      'invalid-catalog-combinations',
    );
    combinations += row.combinations.length;
    if (old.has(key))
      requireThat(old.get(key) === canonical(row), 'existing-release-changed');
    else {
      requireThat(
        row.name === batch.package &&
          typeof row.version === 'string' &&
          batch.versions.includes(row.version) &&
          row.combinations.length > 0 &&
          row.combinations.every(
            (c) =>
              c !== null &&
              typeof c === 'object' &&
              !Array.isArray(c) &&
              c.variant === batch.profile &&
              typeof c.system === 'string' &&
              /^[a-z0-9_-]{1,64}$/.test(c.system),
          ),
        'unexpected-release-addition',
      );
      const systems = new Set(row.combinations.map((c) => c.system));
      requireThat(
        systems.size === row.combinations.length,
        'duplicate-release-target',
      );
      for (const system of systems) addedTargets.add(system);
    }
  }
  requireThat(
    [...old.keys()].every((k) => additions.has(k)) &&
      newReleases.length === oldReleases.length + batch.versions.length &&
      combinations <= project.limits.combinations,
    'missing-or-excess-release-additions',
  );
  return addedTargets;
}

export interface PublicationEvidence {
  schema: 1;
  artifactSha256: string;
  baseSha: string;
  headSha: string;
  policyRevision: string;
  sbom: { artifactSha256: string; digest: string };
  sources: { artifactSha256: string; digest: string };
  patches: { artifactSha256: string; digest: string };
  licenses: { artifactSha256: string; digest: string };
  provenance: { artifactSha256: string; digest: string };
  qualifications: {
    host: string;
    system: string;
    artifactSha256: string;
    environmentDigest: string;
    passed: boolean;
  }[];
}
export function publicationReady(
  e: PublicationEvidence,
  expected: {
    artifactSha256: string;
    headSha: string;
    baseSha: string;
    policyRevision: string;
    environments: Record<string, string>;
  },
  project: Project,
) {
  requireThat(
    e.schema === 1 &&
      /^[0-9a-f]{64}$/.test(e.artifactSha256) &&
      e.artifactSha256 === expected.artifactSha256 &&
      e.baseSha === expected.baseSha &&
      e.headSha === expected.headSha &&
      e.policyRevision === expected.policyRevision,
    'publication-context-mismatch',
  );
  for (const entry of [e.sbom, e.sources, e.patches, e.licenses, e.provenance])
    requireThat(
      entry &&
        entry.artifactSha256 === expected.artifactSha256 &&
        /^[0-9a-f]{64}$/.test(entry.digest),
      'incomplete-publication-evidence',
    );
  for (const host of project.hosts)
    for (const system of ['linux-x86_64-gnu', 'linux-x86_64-musl']) {
      const rows = e.qualifications.filter(
        (q) => q.host === host && q.system === system,
      );
      const [qualification] = rows;
      requireThat(
        rows.length === 1 &&
          qualification &&
          qualification.passed &&
          qualification.artifactSha256 === expected.artifactSha256 &&
          /^[0-9a-f]{64}$/.test(expected.environments[host] ?? '') &&
          qualification.environmentDigest === expected.environments[host],
        'missing-or-wrong-environment-qualification',
      );
    }
  return true;
}
