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
  ImageRun, TableOfContents, PageBreak, BorderStyle, ExternalHyperlink,
  Table, TableRow, TableCell, WidthType, ShadingType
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
    creator: author || 'Cloudstrucc Diagram Generator',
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
    creator: author || 'Cloudstrucc Diagram Generator',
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

/* ------------------------------------------------------------------------
 * A custom report, built block by block in the builder.
 *
 * One difference from the HTML and PDF versions, and it is a real one: a
 * chart becomes a Word TABLE of its figures, not a picture of a chart. Word
 * will not take an SVG without a raster fallback, and the container that
 * builds this has no browser to rasterize one with - so rather than ship an
 * empty frame or a blurry screenshot, the Word file carries the numbers the
 * chart was drawn from, under the chart's own title and caption. Download the
 * HTML or print to PDF for the drawn figure.
 * --------------------------------------------------------------------- */

const CELL_PAD = { top: 60, bottom: 60, left: 110, right: 110 };

// The same rule the HTML report uses, kept in step with it: Yes/No for a
// boolean, thousands separators for a quantity.
const { cellText } = require('./customReportBuilder');

function cell(children, opts) {
  return new TableCell(Object.assign({
    children: children,
    margins: CELL_PAD,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 2, color: 'E4E4E7' },
      bottom: { style: BorderStyle.SINGLE, size: 2, color: 'E4E4E7' },
      left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE }
    }
  }, opts || {}));
}

function dataTable(columns, rows, alignRight, kinds) {
  const header = new TableRow({
    tableHeader: true,
    children: columns.map(c => cell([new Paragraph({
      children: [new TextRun({ text: text(c), bold: true, size: 18, color: INK })],
      alignment: AlignmentType.LEFT
    })], { shading: { type: ShadingType.CLEAR, fill: 'F4F4F5' } }))
  });

  const body = rows.map(r => new TableRow({
    children: columns.map((c, i) => cell([new Paragraph({
      children: [new TextRun({
        text: cellText(r[i], kinds ? kinds[i] : null), size: 18
      })],
      alignment: alignRight && alignRight[i] ? AlignmentType.RIGHT : AlignmentType.LEFT
    })]))
  }));

  return new Table({
    rows: [header].concat(body),
    width: { size: 100, type: WidthType.PERCENTAGE }
  });
}

function caption(label, value) {
  return new Paragraph({
    children: [new TextRun({
      text: value ? `${label} \u2014 ${text(value)}` : label,
      italics: true, size: 18, color: MUTED
    })],
    spacing: { before: 80, after: 240 }
  });
}

// The chart's own rows, reduced to the label column and the chosen series -
// the same reduction the drawn chart makes.
function chartRows(block, ds) {
  const names = (ds.columns || []).map(c => c.name);
  const li = names.indexOf(block.labelColumn);
  const vi = (block.valueColumns || []).map(n => names.indexOf(n))
    .filter(i => i >= 0);
  if (li < 0 || !vi.length) return null;

  const cols = [block.labelColumn].concat(vi.map(i => names[i]));
  const rows = (ds.rows || []).slice(0, block.maxRows || 60)
    .map(r => [r[li]].concat(vi.map(i => r[i])));
  const alignRight = cols.map((c, i) => i > 0);
  const kinds = [li].concat(vi).map(i => (ds.columns[i] || {}).kind);
  return { cols: cols, rows: rows, alignRight: alignRight, kinds: kinds };
}

async function buildCustomDocx(opts) {
  const report = opts.report || {};
  const blocks = Array.isArray(opts.blocks) ? opts.blocks : [];
  const diagrams = opts.diagrams || {};
  const datasets = opts.datasets || {};
  const author = opts.author || '';

  const children = [];
  let sectionNo = 0;
  let figureNo = 0;
  let tableNo = 0;
  let coverDone = false;

  for (const block of blocks) {
    switch (block.type) {
      case 'cover': {
        // Only the first cover becomes the title page; a second one is a
        // divider, so it reads as a part title rather than a second cover.
        if (coverDone) {
          children.push(new Paragraph({ children: [new PageBreak()] }));
          children.push(new Paragraph({
            children: [new TextRun({ text: text(block.title), bold: true, size: 40, color: INK })],
            spacing: { before: 1200, after: 200 }
          }));
          break;
        }
        coverDone = true;
        if (block.eyebrow) {
          children.push(new Paragraph({
            children: [new TextRun({
              text: text(block.eyebrow).toUpperCase(), bold: true, size: 18,
              color: BRAND, characterSpacing: 40
            })],
            spacing: { before: 2400, after: 200 }
          }));
        }
        children.push(new Paragraph({
          children: [new TextRun({
            text: text(block.title || report.title), bold: true, size: 56, color: INK
          })],
          spacing: { before: block.eyebrow ? 0 : 2400, after: 200 }
        }));
        if (block.subtitle) {
          children.push(new Paragraph({
            children: [new TextRun({ text: text(block.subtitle), size: 26, color: MUTED })],
            spacing: { after: 600 }
          }));
        }
        [['Prepared for', block.client], ['Prepared by', block.author || author],
         ['Date', block.date], ['Version', block.version]]
          .filter(pair => pair[1])
          .forEach(pair => children.push(new Paragraph({
            children: [new TextRun({ text: `${pair[0]}: ${text(pair[1])}`, size: 20, color: MUTED })],
            spacing: { after: 60 }
          })));
        children.push(new Paragraph({ children: [new PageBreak()] }));
        break;
      }

      case 'toc':
        children.push(new Paragraph({
          text: text(block.title) || 'Contents', heading: HeadingLevel.HEADING_1
        }));
        children.push(new TableOfContents('Contents', {
          hyperlink: true, headingStyleRange: '1-2'
        }));
        children.push(new Paragraph({
          children: [new TextRun({
            text: 'Right-click and choose "Update field" to populate the contents in Word.',
            size: 17, color: MUTED, italics: true
          })],
          spacing: { before: 120, after: 240 }
        }));
        children.push(new Paragraph({ children: [new PageBreak()] }));
        break;

      case 'heading':
        if (block.level === 2) {
          children.push(new Paragraph({
            text: text(block.text), heading: HeadingLevel.HEADING_2,
            spacing: { before: 280, after: 120 }
          }));
        } else {
          sectionNo++;
          children.push(new Paragraph({
            children: [new TextRun({
              text: `${sectionNo}. ${text(block.text)}`, bold: true, size: 32, color: INK
            })],
            heading: HeadingLevel.HEADING_1,
            spacing: { before: 400, after: 160 }
          }));
        }
        break;

      case 'text':
        children.push(...bodyParagraphs(block.body));
        break;

      case 'callout': {
        const tone = { info: BRAND, good: '008A17', warn: 'B06A00', bad: 'C0392B' }[block.tone] || BRAND;
        if (block.title) {
          children.push(new Paragraph({
            children: [new TextRun({ text: text(block.title), bold: true, size: 21, color: tone })],
            spacing: { before: 200, after: 60 },
            border: { left: { style: BorderStyle.SINGLE, size: 18, color: tone, space: 10 } }
          }));
        }
        children.push(new Paragraph({
          children: [new TextRun({ text: text(block.body), size: 21 })],
          spacing: { after: 220 },
          border: { left: { style: BorderStyle.SINGLE, size: 18, color: tone, space: 10 } }
        }));
        break;
      }

      case 'diagram': {
        const d = diagrams[block.diagramId];
        if (!d || !d.imageData) {
          children.push(caption('A diagram belongs here', block.caption ||
            'It is no longer available.'));
          break;
        }
        figureNo++;
        try {
          const ratio = d.graph && d.graph.width && d.graph.height
            ? d.graph.height / d.graph.width : 0.62;
          const width = 620;
          children.push(new Paragraph({
            children: [new ImageRun({
              data: Buffer.from(d.imageData, 'base64'),
              transformation: { width: width, height: Math.round(width * ratio) }
            })],
            spacing: { before: 160, after: 40 }
          }));
          children.push(caption(`Figure ${figureNo}`, block.caption || d.title));
        } catch (err) {
          children.push(caption(`Figure ${figureNo}`,
            'This diagram could not be placed in the Word file.'));
        }
        break;
      }

      case 'chart': {
        const ds = datasets[block.datasetId];
        const spec = ds ? chartRows(block, ds) : null;
        if (!spec) {
          children.push(caption('A chart belongs here',
            block.caption || 'Its data is no longer available.'));
          break;
        }
        if (block.title) {
          children.push(new Paragraph({
            children: [new TextRun({ text: text(block.title), bold: true, size: 22, color: INK })],
            spacing: { before: 260, after: 100 }
          }));
        }
        tableNo++;
        children.push(dataTable(spec.cols, spec.rows, spec.alignRight, spec.kinds));
        children.push(caption(`Table ${tableNo}`, block.caption ||
          `The figures behind the ${text(block.chartType)} chart.`));
        // Said every time, even when the user wrote their own caption: a
        // reader of the Word file should not have to wonder why a chart they
        // arranged arrived as a table.
        children.push(new Paragraph({
          children: [new TextRun({
            text: `This was a ${text(block.chartType)} chart. Word cannot carry the drawn ` +
                  'figure, so its numbers are above; the chart itself is in the HTML and PDF versions.',
            size: 17, color: MUTED, italics: true
          })],
          spacing: { after: 240 }
        }));
        break;
      }

      case 'table': {
        const ds = datasets[block.datasetId];
        if (!ds) {
          children.push(caption('A table belongs here',
            block.caption || 'Its data is no longer available.'));
          break;
        }
        const names = (ds.columns || []).map(c => c.name);
        const want = (block.columns && block.columns.length) ? block.columns : names;
        const idx = want.map(n => names.indexOf(n)).filter(i => i >= 0);
        const cols = idx.map(i => names[i]);
        const kinds = idx.map(i => (ds.columns[i] || {}).kind);
        const alignRight = kinds.map(k => k === 'number');
        const rows = (ds.rows || []).slice(0, block.maxRows || 50)
          .map(r => idx.map(i => r[i]));
        tableNo++;
        children.push(dataTable(cols, rows, alignRight, kinds));
        children.push(caption(`Table ${tableNo}`, block.caption || ds.name));
        if ((ds.rows || []).length > rows.length) {
          children.push(new Paragraph({
            children: [new TextRun({
              text: `Showing ${rows.length} of ${ds.rows.length} rows.`,
              size: 17, color: MUTED, italics: true
            })],
            spacing: { after: 200 }
          }));
        }
        break;
      }

      case 'image': {
        if (!block.dataUri) break;
        const m = /^data:image\/(png|jpeg|jpg|gif);base64,(.+)$/.exec(block.dataUri);
        if (!m) {
          // An SVG or WebP has no raster Word will take without a fallback.
          children.push(caption('An image belongs here', block.caption ||
            'Its format cannot be placed in a Word file; it is in the HTML version.'));
          break;
        }
        figureNo++;
        try {
          const width = Math.round(620 * ((block.width || 100) / 100));
          children.push(new Paragraph({
            children: [new ImageRun({
              data: Buffer.from(m[2], 'base64'),
              transformation: { width: width, height: Math.round(width * 0.62) }
            })],
            spacing: { before: 160, after: 40 }
          }));
          children.push(caption(`Figure ${figureNo}`, block.caption || block.alt));
        } catch (err) {
          children.push(caption(`Figure ${figureNo}`,
            'This image could not be placed in the Word file.'));
        }
        break;
      }

      case 'pagebreak':
        children.push(new Paragraph({ children: [new PageBreak()] }));
        break;

      default:
        break;
    }
  }

  if (!children.length) {
    children.push(new Paragraph({
      children: [new TextRun({ text: 'This report has no content yet.', size: 21, color: MUTED })]
    }));
  }

  const doc = new Document({
    creator: author || 'AI Diagram Generator',
    title: text(report.title),
    styles: {
      default: {
        document: { run: { font: BODY_FONT, size: 21, color: INK } },
        heading1: { run: { font: BODY_FONT, size: 32, bold: true, color: INK },
                    paragraph: { spacing: { before: 400, after: 160 } } },
        heading2: { run: { font: BODY_FONT, size: 25, bold: true, color: INK },
                    paragraph: { spacing: { before: 280, after: 120 } } }
      }
    },
    sections: [{
      properties: { page: { margin: { top: 1130, bottom: 1130, left: 1130, right: 1130 } } },
      children: children
    }]
  });

  return Packer.toBuffer(doc);
}

module.exports = { buildDocx, buildProjectDocx, buildCustomDocx };
