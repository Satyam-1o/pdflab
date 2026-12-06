import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createDocx } from '../src/services/docx/writeDocx';

const samplePdf = join(tmpdir(), 'pane-e2e-sample.pdf');
const sampleImage = join(tmpdir(), 'pane-e2e-image.png');
const sampleDocx = join(tmpdir(), 'pane-e2e-sample.docx');

test.beforeAll(async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Editable sample heading', { x: 54, y: 750, size: 20, font });
  page.drawText('Second line for conversion', { x: 54, y: 720, size: 12, font });
  writeFileSync(samplePdf, await doc.save());
  writeFileSync(
    sampleImage,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  const word = await createDocx([
    { kind: 'h1', text: 'Word sample title' },
    { kind: 'body', text: 'A paragraph from Word.' },
    { kind: 'bullet', text: 'Bullet from Word' },
  ]);
  writeFileSync(sampleDocx, Buffer.from(await word.arrayBuffer()));
});

async function expectNoSeriousViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  expect(
    serious.map((violation) => `${violation.id}: ${violation.nodes.map((n) => n.target)}`),
  ).toEqual([]);
}

test('home loads and is accessible', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('PDF work.');
  await expectNoSeriousViolations(page);
});

test('an imported PDF survives a reload and opens in the viewer', async ({ page }) => {
  await page.goto('/library');
  await expect(page.getByRole('heading', { name: 'Browser storage' })).toBeVisible();
  await page.getByLabel('Drop PDFs to add them').setInputFiles(samplePdf);
  await expect(page.getByText('pane-e2e-sample.pdf')).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(page.getByText('pane-e2e-sample.pdf')).toBeVisible();
  await page.locator('a[href^="/view/"]').first().click();
  await expect(page.locator('canvas').first()).toBeVisible();
  await expectNoSeriousViolations(page);
});

test('images become a PDF saved to the library', async ({ page }) => {
  await page.goto('/images-to-pdf');
  await page.locator('input[type=file]').setInputFiles(sampleImage);
  await expect(page.getByText('1. pane-e2e-image.png')).toBeVisible();
  await page.getByRole('button', { name: /Create PDF/ }).click();
  await expect(page.getByText('PDF created and saved to your Library')).toBeVisible({
    timeout: 30_000,
  });
});

test('text to PDF exports a draft and restores it after reload', async ({ page }) => {
  await page.goto('/write');
  const body = '# My title\n\n## Section\n\nA paragraph.\n- one\n- two';
  await page.getByRole('textbox', { name: 'Document text' }).fill(body);
  await expect(page.getByText('Saving…')).toBeVisible();
  await expect(page.getByText('Draft saved on this device')).toBeVisible();

  const preview = page.getByRole('region', { name: 'PDF preview' });
  await expect(page.getByText('1 page')).toBeVisible();
  const pageCanvas = preview.locator('canvas[aria-label="Page 1"]');
  await expect(pageCanvas).toBeVisible();
  await expect
    .poll(() => pageCanvas.evaluate((c) => c.getBoundingClientRect().height))
    .toBeGreaterThan(100);
  const portraitHeight = await pageCanvas.evaluate((c) => c.getBoundingClientRect().height);
  await page.getByLabel('Orientation').selectOption('landscape');
  await expect
    .poll(() => pageCanvas.evaluate((c) => c.getBoundingClientRect().height))
    .toBeLessThan(portraitHeight - 40);
  await page.getByLabel('Orientation').selectOption('portrait');

  await page.getByRole('button', { name: 'Export PDF' }).click();
  await expect(page.getByText('PDF created and saved to your Library')).toBeVisible({
    timeout: 30_000,
  });
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Document text' })).toHaveValue(body);

  await page.getByRole('button', { name: 'Clear draft and reset the editor' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Clear draft' }).click();
  await expect(page.getByRole('textbox', { name: 'Document text' })).toHaveValue('');
  await expect(page.getByLabel('Document name')).toHaveValue('Untitled document');
  await expectNoSeriousViolations(page);
});

test('a Word document converts to a PDF', async ({ page }) => {
  await page.goto('/word-to-pdf');
  await page.getByLabel('Drop a Word file here').setInputFiles(sampleDocx);
  await expect(page.getByText('pane-e2e-sample.docx')).toBeVisible();
  await page.getByRole('button', { name: 'Convert to PDF' }).click();
  await expect(page.getByText('PDF created and saved to your Library')).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole('button', { name: /Download .*\.pdf/ })).toBeVisible();
});

test('PDF text converts to an editable Word document', async ({ page }) => {
  await page.goto('/pdf-to-word');
  await page.getByLabel('Add a PDF from disk').setInputFiles(samplePdf);
  const convert = page.getByRole('button', { name: 'Convert to Word' });
  await expect(convert).toBeEnabled({ timeout: 30_000 });
  await convert.click();
  await expect(page.getByText('Word document ready')).toBeVisible({ timeout: 30_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Download .*\.docx/ }).click(),
  ]);
  const path = await download.path();
  expect(path).toBeTruthy();
  const zip = await JSZip.loadAsync(readFileSync(path!));
  const xml = await zip.file('word/document.xml')!.async('text');
  expect(xml).toContain('Editable sample heading');
  expect(xml).toContain('Second line for conversion');
});

test('the old studio link redirects to the writer', async ({ page }) => {
  await page.goto('/studio');
  await expect(page).toHaveURL(/\/write$/);
  await expect(page.getByRole('heading', { name: 'Text to PDF' })).toBeVisible();
});

test('the app works offline after the first visit', async ({ page, context }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) throw new Error('Service workers are unavailable.');
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('PDF work.');

  await page.goto('/write');
  await page.getByRole('textbox', { name: 'Document text' }).fill('# Offline draft');
  await expect(page.locator('canvas[aria-label="Page 1"]')).toBeVisible();
});

test('key tool pages have no serious accessibility issues', async ({ page }) => {
  for (const path of ['/library', '/write', '/word-to-pdf', '/pdf-to-word']) {
    await page.goto(path);
    await expectNoSeriousViolations(page);
  }
});
