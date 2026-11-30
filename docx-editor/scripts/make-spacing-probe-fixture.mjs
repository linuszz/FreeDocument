/**
 * Builds `e2e/fixtures/spacing-probe.docx` — a synthetic document whose only
 * purpose is to pin down how an engine combines a paragraph's `w:after` with the
 * next paragraph's `w:before` (sum vs max) and where it breaks pages.
 *
 * Layout mirrors the client's `template-618.docx`:
 *   - body paragraphs:  w:line="300" auto, w:after="120"       (19.5pt lines + 6pt)
 *   - heading:          w:before="240" w:after="120" line="360" (12pt before + 6pt)
 *   - A4, 1440/1800 twip margins, w:docGrid type="lines" linePitch="312"
 *
 * The content is filler text ("Body 01"…), so the fixture is safe to keep in the
 * public repo and the gaps are trivially measurable from a rendered PDF.
 */
import JSZip from 'jszip';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'e2e', 'fixtures', 'spacing-probe.docx');

const NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function paragraph(style, text, { bold = false, size = 24 } = {}) {
  const rPr = `<w:rPr>${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/></w:rPr>`;
  return (
    `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>` +
    `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
  );
}

const body = [];
for (let i = 1; i <= 6; i++) body.push(paragraph('ProbeBody', `Body ${String(i).padStart(2, '0')}`));
body.push(paragraph('ProbeHead', 'HEADING', { bold: true }));
for (let i = 7; i <= 9; i++) body.push(paragraph('ProbeBody', `Body ${String(i).padStart(2, '0')}`));

const documentXml =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<w:document ${NS}><w:body>${body.join('')}` +
  `<w:sectPr>` +
  `<w:pgSz w:w="11906" w:h="16838"/>` +
  `<w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" ` +
  `w:header="851" w:footer="992" w:gutter="0"/>` +
  `<w:cols w:space="425" w:num="1"/>` +
  `<w:docGrid w:type="lines" w:linePitch="312" w:charSpace="0"/>` +
  `</w:sectPr></w:body></w:document>`;

const stylesXml =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<w:styles ${NS}>` +
  `<w:docDefaults><w:rPrDefault><w:rPr>` +
  `<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun" w:cs="Times New Roman"/>` +
  `<w:sz w:val="24"/><w:szCs w:val="24"/>` +
  `</w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults>` +
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
  `<w:style w:type="paragraph" w:styleId="ProbeBody"><w:name w:val="Probe Body"/>` +
  `<w:basedOn w:val="Normal"/><w:qFormat/>` +
  `<w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr>` +
  `<w:rPr><w:sz w:val="24"/></w:rPr></w:style>` +
  `<w:style w:type="paragraph" w:styleId="ProbeHead"><w:name w:val="Probe Heading"/>` +
  `<w:basedOn w:val="Normal"/><w:qFormat/>` +
  `<w:pPr><w:spacing w:before="240" w:after="120" w:line="360" w:lineRule="auto"/></w:pPr>` +
  `<w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>` +
  `</w:styles>`;

const contentTypes =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
  `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
  `</Types>`;

const rootRels =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
  `</Relationships>`;

const docRels =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
  `</Relationships>`;

const zip = new JSZip();
zip.file('[Content_Types].xml', contentTypes);
zip.file('_rels/.rels', rootRels);
zip.file('word/document.xml', documentXml);
zip.file('word/styles.xml', stylesXml);
zip.file('word/_rels/document.xml.rels', docRels);

const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
writeFileSync(out, buf);
console.log('wrote', out, buf.length, 'bytes');