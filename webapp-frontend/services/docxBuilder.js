/* Builds the .docx version of a report.
 *
 * Word cannot show the interactive diagram, so this embeds the rendered PNG
 * instead and keeps everything else - cover, contents, narrative, per-artifact
 * detail - as real Word structure: styled headings, bullet lists and a
 * generated table of contents, so the document is editable rather than a
 * picture of a document.
 */

const {
  Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType,
  ImageRun, TableOfContents, PageBreak, BorderStyle, ExternalHyperlink
} = require('docx');

const BRAND = '0F75BC';
const INK = '09090B';
const MUTED = '5F5F6A';

function text(value) {
  return String(value == null ? '' : value);
}

function para(content, opts) {
  return new Paragraph(Object.assign({ children: [new TextRun(text(content))] }, opts || {}));
}

function bodyParagraphs(value) {
  const blocks = text(value).split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  if (!blocks.length) return [];
  return blocks.map(b => new Paragraph({
    children: [new TextRun({ text: b, size: 21 })],
    spacing: { after: 160, line: 300 }
  }));
}

function bullets(items) {
  return (items || []).filter(Boolean).map(i => new Paragraph({
    children: [new TextRun({ text: text(i), size: 21 })],
    bullet: { level: 0 },
    spacing: { after: 60 }
  }));
}

function label(value) {
  return new Paragraph({
    children: [new TextRun({
      text: text(value).toUpperCase(), bold: true, size: 16,
      color: MUTED, characterSpacing: 24
    })],
    spacing: { before: 200, after: 80 }
  });
}

/**
 * @param {object} opts  report, diagram, author, generatedAt
 * @returns {Promise<Buffer>}
 */
async function buildDocx(opts) {
  const report = opts.report || {};
  const diagram = opts.diagram || {};
  const author = opts.author || '';
  const generatedAt = opts.generatedAt || new Date();

  const title = report.title || diagram.title || 'Architecture Report';
  const artifacts = Array.isArray(report.artifacts) ? report.artifacts : [];
  const groups = Array.isArray(report.groups) ? report.groups : [];
  const flows = Array.isArray(report.flows) ? report.flows : [];
  const risks = Array.isArray(report.risks) ? report.risks : [];

  const dateText = new Date(generatedAt).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric'
  });

  const children = [];

  // ---- cover -------------------------------------------------------------
  children.push(new Paragraph({
    children: [new TextRun({
      text: text(report.reportTypeTitle || 'Architecture Overview').toUpperCase(),
      bold: true, size: 18, color: BRAND, characterSpacing: 40
    })],
    spacing: { before: 2400, after: 200 }
  }));
  children.push(new Paragraph({
    children: [new TextRun({ text: title, bold: true, size: 56, color: INK })],
    spacing: { after: 200 }
  }));
  if (report.subtitle) {
    children.push(new Paragraph({
      children: [new TextRun({ text: text(report.subtitle), size: 26, color: MUTED })],
      spacing: { after: 600 }
    }));
  }
  const meta = [`Date: ${dateText}`];
  if (author) meta.push(`Prepared by: ${author}`);
  meta.push(`Components: ${artifacts.length}`);
  if (diagram.style) meta.push(`Icon set: ${diagram.style}`);
  meta.forEach(m => children.push(new Paragraph({
    children: [new TextRun({ text: m, size: 20, color: MUTED })],
    spacing: { after: 60 },
    border: { top: { style: BorderStyle.NONE } }
  })));
  children.push(new Paragraph({ children: [new PageBreak()] }));

  // ---- contents ----------------------------------------------------------
  children.push(new Paragraph({ text: 'Contents', heading: HeadingLevel.HEADING_1 }));
  children.push(new TableOfContents('Contents', { hyperlink: true, headingStyleRange: '1-2' }));
  children.push(new Paragraph({
    children: [new TextRun({
      text: 'Right-click and choose "Update field" to populate the contents in Word.',
      size: 17, color: MUTED, italics: true
    })],
    spacing: { before: 120 }
  }));
  children.push(new Paragraph({ children: [new PageBreak()] }));

  // ---- 1 summary ---------------------------------------------------------
  children.push(new Paragraph({ text: 'Executive summary', heading: HeadingLevel.HEADING_1 }));
  children.push(...bodyParagraphs(report.executiveSummary));

  // ---- 2 diagram ---------------------------------------------------------
  children.push(new Paragraph({ text: 'The diagram', heading: HeadingLevel.HEADING_1 }));
  if (diagram.imageData) {
    try {
      const buffer = Buffer.from(diagram.imageData, 'base64');
      // Fit the page's text column; height follows the graph's own ratio.
      const ratio = (opts.graph && opts.graph.width && opts.graph.height)
        ? opts.graph.height / opts.graph.width : 0.68;
      const width = 600;
      children.push(new Paragraph({
        children: [new ImageRun({
          data: buffer,
          transformation: { width, height: Math.round(width * ratio) }
        })],
        alignment: AlignmentType.CENTER,
        spacing: { after: 120 }
      }));
    } catch (err) {
      children.push(para('The diagram image could not be embedded.', { spacing: { after: 160 } }));
    }
  }
  children.push(new Paragraph({
    children: [new TextRun({
      text: `Figure 1 - ${title}. Every component is described under "Artifact reference".`,
      size: 18, color: MUTED, italics: true
    })],
    spacing: { after: 240 }
  }));

  // ---- 3 narrative -------------------------------------------------------
  children.push(new Paragraph({ text: 'What the diagram depicts', heading: HeadingLevel.HEADING_1 }));
  children.push(...bodyParagraphs(report.narrative));

  // ---- groups ------------------------------------------------------------
  if (groups.length) {
    children.push(new Paragraph({ text: 'Zones and groupings', heading: HeadingLevel.HEADING_1 }));
    groups.forEach(g => {
      children.push(new Paragraph({ text: text(g.name), heading: HeadingLevel.HEADING_2 }));
      children.push(...bodyParagraphs(g.purpose));
    });
  }

  // ---- flows -------------------------------------------------------------
  if (flows.length) {
    children.push(new Paragraph({ text: 'Key flows', heading: HeadingLevel.HEADING_1 }));
    flows.forEach(f => {
      children.push(new Paragraph({ text: text(f.name), heading: HeadingLevel.HEADING_2 }));
      (f.steps || []).forEach((s, i) => children.push(new Paragraph({
        children: [new TextRun({ text: `${i + 1}. ${text(s)}`, size: 21 })],
        spacing: { after: 60 }, indent: { left: 360 }
      })));
    });
  }

  // ---- artifact reference ------------------------------------------------
  children.push(new Paragraph({ text: 'Artifact reference', heading: HeadingLevel.HEADING_1 }));
  artifacts.forEach(a => {
    children.push(new Paragraph({ text: text(a.label), heading: HeadingLevel.HEADING_2 }));
    if (a.role) {
      children.push(new Paragraph({
        children: [new TextRun({ text: text(a.role), bold: true, size: 20, color: BRAND })],
        spacing: { after: 120 }
      }));
    }
    children.push(...bodyParagraphs(a.detail));
    if (a.responsibilities && a.responsibilities.length) {
      children.push(label('Responsibilities'));
      children.push(...bullets(a.responsibilities));
    }
    if (a.considerations) {
      children.push(label('What to watch'));
      children.push(...bodyParagraphs(a.considerations));
    }
  });

  // ---- risks -------------------------------------------------------------
  if (risks.length) {
    children.push(new Paragraph({ text: 'Risks and observations', heading: HeadingLevel.HEADING_1 }));
    children.push(...bullets(risks));
  }

  const doc = new Document({
    creator: author || 'CloudStrucc Diagram Generator',
    title,
    description: text(report.subtitle),
    styles: {
      default: {
        document: { run: { font: 'Calibri', size: 21, color: INK } }
      },
      paragraphStyles: [
        {
          id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal',
          quickFormat: true,
          run: { size: 34, bold: true, color: INK },
          paragraph: { spacing: { before: 400, after: 200 } }
        },
        {
          id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal',
          quickFormat: true,
          run: { size: 26, bold: true, color: INK },
          paragraph: { spacing: { before: 300, after: 120 } }
        }
      ]
    },
    sections: [{
      properties: { page: { margin: { top: 1000, bottom: 1000, left: 1000, right: 1000 } } },
      children
    }]
  });

  return Packer.toBuffer(doc);
}

module.exports = { buildDocx };
