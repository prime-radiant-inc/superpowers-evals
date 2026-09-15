import { createHash } from 'node:crypto';
import {
  type Criterion,
  CriterionSchema,
  type Rubric,
  RubricSchema,
  SafeIdSchema,
} from '../contracts/grading.ts';

type StoryCard = {
  id: string;
  title: string;
  status: string;
  tags: string[];
  parent?: string;
  stakeholder?: string;
  description: string;
  acceptanceCriteria: string[];
};

/**
 * Parse the story-card format used by Gauntlet. This intentionally mirrors
 * the donor parser's line semantics: only the grading admission rule and
 * criterion identity are added here.
 */
function parseStoryCard(content: string): StoryCard {
  const { frontmatter, body } = splitFrontmatter(content);
  const id = frontmatter['id'];
  const title = frontmatter['title'];
  if (!id) throw new Error('Story card missing required field: id');
  if (!title) throw new Error('Story card missing required field: title');

  // Card IDs become part of a Gauntlet run directory, so retain the donor's
  // value only when it is a safe single path component.
  SafeIdSchema.parse(id);
  if (frontmatter['parent'] !== undefined) {
    SafeIdSchema.parse(frontmatter['parent']);
  }

  return {
    id,
    title,
    status: frontmatter['status'] || 'draft',
    tags: frontmatter['tags']
      ? frontmatter['tags']
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean)
      : [],
    ...(frontmatter['parent'] === undefined
      ? {}
      : { parent: frontmatter['parent'] }),
    ...(frontmatter['stakeholder'] === undefined
      ? {}
      : { stakeholder: frontmatter['stakeholder'] }),
    description: bodyDescription(body),
    acceptanceCriteria: bodyCriteria(body),
  };
}

function splitFrontmatter(content: string): {
  frontmatter: Record<string, string>;
  body: string;
} {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: content };

  const frontmatter: Record<string, string> = {};
  for (const line of (match[1] ?? '').split('\n')) {
    const index = line.indexOf(':');
    if (index === -1) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    frontmatter[key] = value;
  }
  return { frontmatter, body: match[2] ?? '' };
}

function bodyDescription(body: string): string {
  const marker = '## Acceptance Criteria';
  const markerIndex = body.indexOf(marker);
  return markerIndex === -1 ? body.trim() : body.slice(0, markerIndex).trim();
}

function bodyCriteria(body: string): string[] {
  const marker = '## Acceptance Criteria';
  const markerIndex = body.indexOf(marker);
  if (markerIndex === -1) return [];

  const criteriaSection = body.slice(markerIndex + marker.length).trim();
  const acceptanceCriteria: string[] = [];
  let current: string[] | null = null;
  for (const rawLine of criteriaSection.split('\n')) {
    const line = rawLine.trim();
    if (/^#{1,6}\s/.test(line)) break;
    if (line.startsWith('- ')) {
      if (current !== null) acceptanceCriteria.push(current.join(' '));
      current = [line.slice(2).trim()];
    } else if (line === '') {
      if (current !== null) acceptanceCriteria.push(current.join(' '));
      current = null;
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null) acceptanceCriteria.push(current.join(' '));
  return acceptanceCriteria;
}

function serializeStoryCard(card: StoryCard): string {
  const lines: string[] = ['---'];
  lines.push(`id: ${card.id}`);
  lines.push(`title: ${card.title}`);
  lines.push(`status: ${card.status}`);
  if (card.tags.length > 0) lines.push(`tags: ${card.tags.join(', ')}`);
  if (card.parent !== undefined) lines.push(`parent: ${card.parent}`);
  if (card.stakeholder !== undefined) {
    lines.push(`stakeholder: ${card.stakeholder}`);
  }
  lines.push('---');
  lines.push('');
  lines.push(card.description);
  if (card.acceptanceCriteria.length > 0) {
    lines.push('');
    lines.push('## Acceptance Criteria');
    for (const criterion of card.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function sha256(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function assertSameCriteria(
  actual: readonly string[],
  expected: readonly string[],
  message: string,
): void {
  if (
    actual.length !== expected.length ||
    actual.some((criterion, index) => criterion !== expected[index])
  ) {
    throw new Error(message);
  }
}

export function parseRubric(raw: string): Rubric {
  const card = parseStoryCard(raw);
  const criteria: Criterion[] = card.acceptanceCriteria.map((text, index) => {
    const criterion = {
      criterion_id: `criterion-${String(index + 1).padStart(3, '0')}`,
      text,
    };
    return CriterionSchema.parse(criterion);
  });
  if (criteria.length === 0) {
    throw new Error(
      'Rubric must contain at least one nonempty acceptance criterion',
    );
  }
  if (criteria.every((criterion) => criterion.text.trim().length === 0)) {
    throw new Error(
      'Rubric must contain at least one nonempty acceptance criterion',
    );
  }

  return RubricSchema.parse({
    sha256: sha256(raw),
    raw,
    card_id: card.id,
    title: card.title,
    description: card.description,
    criteria,
  });
}

export function splitRubric(
  rubric: Rubric,
  criterionIds: readonly string[],
): string {
  const parsedRubric = RubricSchema.parse(rubric);
  if (sha256(parsedRubric.raw) !== parsedRubric.sha256) {
    throw new Error('Rubric raw bytes do not match its SHA-256 digest');
  }
  const sourceCard = parseStoryCard(parsedRubric.raw);
  assertSameCriteria(
    sourceCard.acceptanceCriteria,
    parsedRubric.criteria.map((criterion) => criterion.text),
    'Rubric criterion table does not match its raw story card',
  );

  if (criterionIds.length === 0) {
    throw new Error('Split rubric must select at least one criterion');
  }
  const requested = new Set<string>();
  for (const criterionId of criterionIds) {
    SafeIdSchema.parse(criterionId);
    if (requested.has(criterionId)) {
      throw new Error(`Duplicate rubric criterion assignment: ${criterionId}`);
    }
    requested.add(criterionId);
  }
  const selected = parsedRubric.criteria.filter((criterion) =>
    requested.has(criterion.criterion_id),
  );
  if (selected.length !== requested.size) {
    const known = new Set(
      parsedRubric.criteria.map((criterion) => criterion.criterion_id),
    );
    const unknown = criterionIds.find((criterionId) => !known.has(criterionId));
    throw new Error(`Unknown rubric criterion: ${unknown ?? 'unknown'}`);
  }

  const serialized = serializeStoryCard({
    ...sourceCard,
    acceptanceCriteria: selected.map((criterion) => criterion.text),
  });
  const reparsed = parseRubric(serialized);
  assertSameCriteria(
    reparsed.criteria.map((criterion) => criterion.text),
    selected.map((criterion) => criterion.text),
    'Split rubric serialization changed criterion text or order',
  );
  if (reparsed.description !== parsedRubric.description) {
    throw new Error('Split rubric serialization changed its description');
  }
  return serialized;
}

export { Sha256Schema } from '../contracts/grading.ts';
