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

/* Word substitutes a font the reader does not have, so this is the one place
 * where brand type is a trade rather than a win: Inter looks right on a
 * machine that has it, and Word falls back on one that does not. The colours
 * below are the brand's own and always apply. */
const BODY_FONT = 'Inter';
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

  // Match the HTML report: some types rename the generic headings.
  const titles = report.sectionTitles || {};
  const h = (key, fallback) => titles[key] || fallback;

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
  children.push(new Paragraph({ text: h('summary', 'Executive summary'), heading: HeadingLevel.HEADING_1 }));
  children.push(...bodyParagraphs(report.executiveSummary));

  // ---- 2 diagram ---------------------------------------------------------
  children.push(new Paragraph({ text: h('diagram', 'The diagram'), heading: HeadingLevel.HEADING_1 }));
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
      text: `Figure 1 - ${title}. Every component is described under ` +
            `"${h('artifacts', 'Artifact reference')}".`,
      size: 18, color: MUTED, italics: true
    })],
    spacing: { after: 240 }
  }));

  // ---- 3 narrative -------------------------------------------------------
  children.push(new Paragraph({ text: h('narrative', 'What the diagram depicts'), heading: HeadingLevel.HEADING_1 }));
  children.push(...bodyParagraphs(report.narrative));

  // ---- groups ------------------------------------------------------------
  if (groups.length) {
    children.push(new Paragraph({ text: h('groups', 'Zones and groupings'), heading: HeadingLevel.HEADING_1 }));
    groups.forEach(g => {
      children.push(new Paragraph({ text: text(g.name), heading: HeadingLevel.HEADING_2 }));
      children.push(...bodyParagraphs(g.purpose));
    });
  }

  // ---- flows -------------------------------------------------------------
  if (flows.length) {
    children.push(new Paragraph({ text: h('flows', 'Key flows'), heading: HeadingLevel.HEADING_1 }));
    flows.forEach(f => {
      children.push(new Paragraph({ text: text(f.name), heading: HeadingLevel.HEADING_2 }));
      (f.steps || []).forEach((s, i) => children.push(new Paragraph({
        children: [new TextRun({ text: `${i + 1}. ${text(s)}`, size: 21 })],
        spacing: { after: 60 }, indent: { left: 360 }
      })));
    });
  }

  // ---- artifact reference ------------------------------------------------
  children.push(new Paragraph({ text: h('artifacts', 'Artifact reference'), heading: HeadingLevel.HEADING_1 }));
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
    children.push(new Paragraph({ text: h('risks', 'Risks and observations'), heading: HeadingLevel.HEADING_1 }));
    children.push(...bullets(risks));
  }

  const doc = new Document({
    creator: author || 'CloudStrucc Diagram Generator',
    title,
    description: text(report.subtitle),
    styles: {
      default: {
        document: { run: { font: BODY_FONT, size: 21, color: INK } }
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

/* One chapter's worth of content, at Heading2 and below.
 *
 * Artifact names are bold paragraphs rather than headings on purpose: in a book
 * covering a dozen diagrams, putting every component in the contents table
 * makes the table longer than some of the chapters. */
function chapterBody(children, content, imageData, graph, figureNo) {
  if (content.intro) children.push(...bodyParagraphs(content.intro));

  if (imageData) {
    try {
      const buffer = Buffer.from(imageData, 'base64');
      const ratio = graph && graph.height && graph.width ? graph.height / graph.width : 0.62;
      const width = 620;
      children.push(new Paragraph({
        children: [new ImageRun({
          data: buffer,
          transformation: { width, height: Math.round(width * ratio) }
        })],
        spacing: { before: 120, after: 80 }
      }));
      children.push(new Paragraph({
        children: [new TextRun({
          text: `Figure ${figureNo} \u2014 ${text(content.title)}`,
          italics: true, size: 18, color: MUTED
        })],
        spacing: { after: 220 }
      }));
    } catch (err) {
      children.push(para('The diagram image could not be embedded.', { spacing: { after: 160 } }));
    }
  }

  const body = content.content || {};
  if (body.narrative) {
    children.push(new Paragraph({ text: 'What this diagram depicts', heading: HeadingLevel.HEADING_2 }));
    children.push(...bodyParagraphs(body.narrative));
  }

  const groups = Array.isArray(body.groups) ? body.groups : [];
  if (groups.length) {
    children.push(new Paragraph({ text: 'Zones and groupings', heading: HeadingLevel.HEADING_2 }));
    groups.forEach(g => {
      children.push(label(g.name));
      children.push(...bodyParagraphs(g.purpose));
    });
  }

  const flows = Array.isArray(body.flows) ? body.flows : [];
  if (flows.length) {
    children.push(new Paragraph({ text: 'Key flows', heading: HeadingLevel.HEADING_2 }));
    flows.forEach(f => {
      children.push(label(f.name));
      (f.steps || []).forEach((st, i) => children.push(new Paragraph({
        text: `${i + 1}. ${text(st)}`, spacing: { after: 60 }
      })));
    });
  }

  const artifacts = Array.isArray(body.artifacts) ? body.artifacts : [];
  if (artifacts.length) {
    children.push(new Paragraph({ text: 'Components', heading: HeadingLevel.HEADING_2 }));
    artifacts.forEach(a => {
      children.push(new Paragraph({
        children: [
          new TextRun({ text: text(a.label), bold: true, size: 23 }),
          a.role ? new TextRun({ text: `  \u2014  ${text(a.role)}`, color: MUTED, size: 20 })
                 : new TextRun({ text: '' })
        ],
        spacing: { before: 200, after: 60 }
      }));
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
  }

  const risks = Array.isArray(body.risks) ? body.risks : [];
  if (risks.length) {
    children.push(new Paragraph({ text: 'Notes on this diagram', heading: HeadingLevel.HEADING_2 }));
    children.push(...bullets(risks));
  }
}

/**
 * The Word version of a project report: a chapter per diagram.
 *
 * @param {object} opts  report, project, chapters [{title,intro,content,imageData,graph}],
 *                       author, generatedAt
 * @returns {Promise<Buffer>}
 */
async function buildProjectDocx(opts) {
  const report = opts.report || {};
  const project = opts.project || {};
  const chapters = Array.isArray(opts.chapters) ? opts.chapters : [];
  const author = opts.author || '';
  const generatedAt = opts.generatedAt || new Date();

  const title = report.title || project.name || 'Project Report';
  const risks = Array.isArray(report.risks) ? report.risks : [];
  const dateText = new Date(generatedAt).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric'
  });

  const children = [];

  // ---- cover -------------------------------------------------------------
  children.push(new Paragraph({
    children: [new TextRun({
      text: text(report.reportTypeTitle || 'Project Report').toUpperCase(),
      bold: true, size: 18, color: BRAND, characterSpacing: 40
    })],
    spacing: { before: 2400, after: 200 }
  }));
  children.push(new Paragraph({
    children: [new TextRun({ text: title, bold: true, size: 56, color: INK })],
    spacing: { after: 160 }
  }));
  if (report.subtitle || project.description) {
    children.push(new Paragraph({
      children: [new TextRun({
        text: text(report.subtitle || project.description), size: 26, color: MUTED
      })],
      spacing: { after: 400 }
    }));
  }
  const meta = [['Date', dateText]];
  if (project.client) meta.push(['Prepared for', project.client]);
  if (author) meta.push(['Prepared by', author]);
  meta.push(['Diagrams', String(chapters.length)]);
  meta.forEach(m => children.push(new Paragraph({
    children: [
      new TextRun({ text: `${m[0]}  `, bold: true, size: 18, color: MUTED }),
      new TextRun({ text: text(m[1]), size: 20, color: INK })
    ],
    spacing: { after: 60 }
  })));
  children.push(new Paragraph({ children: [new PageBreak()] }));

  // ---- contents ----------------------------------------------------------
  children.push(new Paragraph({ text: 'Contents', heading: HeadingLevel.HEADING_1 }));
  children.push(new TableOfContents('Contents', { hyperlink: true, headingStyleRange: '1-2' }));
  children.push(new Paragraph({
    children: [new TextRun({
      text: 'Right-click and choose "Update field" to fill this in.',
      italics: true, size: 17, color: MUTED
    })],
    spacing: { before: 120 }
  }));
  children.push(new Paragraph({ children: [new PageBreak()] }));

  // ---- the parts that only exist across the whole set --------------------
  children.push(new Paragraph({ text: 'Executive summary', heading: HeadingLevel.HEADING_1 }));
  children.push(...bodyParagraphs(report.executiveSummary));

  children.push(new Paragraph({
    text: 'How these diagrams fit together', heading: HeadingLevel.HEADING_1
  }));
  children.push(...bodyParagraphs(report.narrative));

  // ---- a chapter per diagram ---------------------------------------------
  chapters.forEach((c, i) => {
    children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(new Paragraph({
      text: text(c.title) || `Diagram ${i + 1}`, heading: HeadingLevel.HEADING_1
    }));
    chapterBody(children, c, c.imageData, c.graph, i + 1);
  });

  if (risks.length) {
    children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(new Paragraph({
      text: 'Cross-cutting observations', heading: HeadingLevel.HEADING_1
    }));
    children.push(...bullets(risks));
  }

  const doc = new Document({
    creator: author || 'CloudStrucc Diagram Generator',
    title,
    description: text(report.subtitle),
    styles: {
      default: { document: { run: { font: BODY_FONT, size: 21, color: INK } } },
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

module.exports = { buildDocx, buildProjectDocx };
