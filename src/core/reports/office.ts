import * as fs from "fs";
import { reportRows, resolvedReport, type ReportSpec } from "./spec";

/** Office libraries load only when their format is requested, not on ordinary
 * model turns or when opening the report capability. */
export async function exportOfficeReport(spec: ReportSpec, format: "docx" | "xlsx" | "pptx", sectionShots: Record<string,string> = {}): Promise<Buffer> {
  const resolved = resolvedReport(spec);
  if (format === "xlsx") {
    const { default: ExcelJS } = await import("exceljs");
    const book=new ExcelJS.Workbook();book.creator="CLASP";book.title=spec.title;
    const sheet=book.addWorksheet("Report", {views:[{state:"frozen",ySplit:1}]});
    const rows=reportRows(resolved);sheet.addRows(rows);
    const width=Math.max(2,...rows.map(row=>row.length));
    for(let col=1;col<=width;col++)sheet.getColumn(col).width=col===1?42:26;
    sheet.eachRow(row=>{row.eachCell(cell=>{cell.alignment={vertical:"top",wrapText:true};if(typeof cell.value==="number")cell.numFmt="#,##0.########";});});
    sheet.getRow(1).font={size:20,bold:true,color:{argb:"FF17283A"}};
    sheet.getRow(1).height=32;
    for(const control of spec.controls||[]){if(!book.getWorksheet("Scenario inputs"))book.addWorksheet("Scenario inputs").addRow(["Control","Initial value","Minimum","Maximum"]);book.getWorksheet("Scenario inputs")!.addRow([control.label,control.value,control.min,control.max]);}
    const buffer=await book.xlsx.writeBuffer();return Buffer.from(buffer);
  }
  if(format === "docx"){
    const {Document,Packer,Paragraph,TextRun,Table,TableRow,TableCell,HeadingLevel,WidthType,ImageRun}=await import("docx");
    const richText = (text: string) => text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g).filter(Boolean).map(part =>
      part.startsWith("**") && part.endsWith("**") ? new TextRun({text:part.slice(2,-2),bold:true}) :
      part.startsWith("`") && part.endsWith("`") ? new TextRun({text:part.slice(1,-1),font:"Consolas"}) :
      part.startsWith("*") && part.endsWith("*") ? new TextRun({text:part.slice(1,-1),italics:true}) : new TextRun(part));
    const textParagraph = (line: string) => {
      const heading=/^(#{1,3})\s+(.+)$/.exec(line),bullet=/^\s*(?:[-*]|\d+\.)\s+(.+)$/.exec(line),quote=/^>\s?(.*)$/.exec(line);
      return new Paragraph({children:richText(heading?.[2] || bullet?.[1] || quote?.[1] || line),...(heading?{heading:[HeadingLevel.HEADING_2,HeadingLevel.HEADING_3,HeadingLevel.HEADING_4][heading[1].length-1]}:{}),...(bullet?{bullet:{level:0}}:{}),...(quote?{indent:{left:360}}:{})});
    };
    const body:any[]=[new Paragraph({text:spec.title,heading:HeadingLevel.TITLE}),new Paragraph(spec.subtitle||""),new Paragraph(spec.summary||"")];
    if(spec.illustrative)body.push(new Paragraph({children:[new TextRun({text:"Illustrative data - not actual business figures.",italics:true})]}));
    for(const [index,section] of resolved.sections.entries()){
      body.push(new Paragraph({text:section.title,heading:HeadingLevel.HEADING_1}),new Paragraph(section.description||""));
      const shot=sectionShots[index];
      if(shot&&["chart","diagram","map","image"].includes(section.type)&&fs.existsSync(shot)){
        const png=fs.readFileSync(shot);const width=png.readUInt32BE(16),height=png.readUInt32BE(20);const scale=Math.min(580/width,650/height);
        body.push(new Paragraph({children:[new ImageRun({data:png,type:"png",transformation:{width:Math.round(width*scale),height:Math.round(height*scale)},altText:{title:section.title,description:section.description||section.title,name:section.title}})]}));
      }
      const rows=reportRows({...resolved,title:"",summary:"",illustrative:false,sources:[],sections:[section]}).slice(5);
      const tableRows=rows.filter(row=>row.length>1);
      for(const row of rows.filter(row=>row.length===1&&row[0]))body.push(textParagraph(String(row[0])));
      if(tableRows.length){const width=Math.max(...tableRows.map(row=>row.length));body.push(new Table({width:{size:100,type:WidthType.PERCENTAGE},rows:tableRows.map(row=>new TableRow({children:Array.from({length:width},(_,i)=>new TableCell({children:[new Paragraph(String(row[i]??""))]}))}))}));}
    }
    if(spec.sources?.length)body.push(new Paragraph({text:"Sources",heading:HeadingLevel.HEADING_1}),...spec.sources.map(s=>new Paragraph([s.title,s.url,s.note].filter(Boolean).join(" — "))));
    return Packer.toBuffer(new Document({creator:"CLASP",title:spec.title,sections:[{children:body}],styles:{default:{document:{run:{font:"Calibri",size:22},paragraph:{spacing:{after:140}}}}}}));
  }
  const {default:PptxGenJS}=await import("pptxgenjs");
  const deck=new PptxGenJS();deck.layout="LAYOUT_WIDE";deck.author="CLASP";deck.title=spec.title;deck.subject=spec.summary||spec.title;
  const cover=deck.addSlide();cover.background={color:"0B111B"};cover.addText(spec.title,{x:.6,y:1.1,w:12.1,h:1.3,fontSize:32,bold:true,color:"F0F5FC",breakLine:false});
  cover.addText([spec.subtitle,spec.summary,spec.illustrative?"Illustrative data - not actual business figures.":""].filter(Boolean).join("\n\n"),{x:.6,y:2.7,w:11.8,h:3.7,fontSize:17,color:"A9B9CC",fit:"shrink",valign:"top"});
  for(const [index,section] of resolved.sections.entries()){
    const slide=deck.addSlide();slide.addText(section.title,{x:.5,y:.35,w:12.3,h:.55,fontSize:23,bold:true,color:"17283A"});
    if(section.description)slide.addText(section.description,{x:.5,y:.95,w:12.3,h:.55,fontSize:12,color:"50667E",fit:"shrink"});
    const shot=sectionShots[index];
    if(shot&&fs.existsSync(shot)){const png=fs.readFileSync(shot);const width=png.readUInt32BE(16),height=png.readUInt32BE(20);const scale=Math.min(12.3/width,5.25/height);const w=width*scale,h=height*scale;slide.addImage({path:shot,x:.5+(12.3-w)/2,y:1.55+(5.25-h)/2,w,h});}
    else if(section.series&&section.chartType!=="scatter"){
      const type=section.chartType==="bar"?deck.ChartType.bar:section.chartType==="donut"?deck.ChartType.doughnut:section.chartType==="area"?deck.ChartType.area:deck.ChartType.line;
      slide.addChart(type,section.series.map(s=>({name:s.name,labels:section.labels!,values:s.values.map(Number)})),{x:.6,y:1.6,w:12,h:4.9,showLegend:true,showTitle:false,chartColors:["5FAFFF","79DFB7","E7B86B"]});
    }else{
      const rows=reportRows({...resolved,title:"",summary:"",illustrative:false,sources:[],sections:[section]}).slice(5).filter(row=>row.some(cell=>cell!==""));
      const lines=rows.map(row=>row.map(cell=>String(cell??"")).join("   |   "));
      // Additional slides preserve all rows rather than shrinking a long table
      // or report paragraph beyond readability.
      const chunks:Array<string[]>=[];let current:string[]=[];let chars=0;
      for(const line of lines){for(let start=0;start<Math.max(1,line.length);start+=500){const part=line.slice(start,start+500);if(current.length>=16||chars+part.length>2500){chunks.push(current);current=[];chars=0;}current.push(part);chars+=part.length;}}
      chunks.push(current);
      chunks.forEach((chunk,i)=>{const target=i?deck.addSlide():slide;if(i)target.addText(section.title+" (continued)",{x:.5,y:.35,w:12.3,h:.55,fontSize:23,bold:true,color:"17283A"});target.addText(chunk.join("\n"),{x:.6,y:1.6,w:12,h:5.3,fontSize:15,color:"17283A",fit:"shrink",valign:"top",breakLine:false});});
    }
    if(section.source)slide.addText(section.source,{x:.5,y:7,w:12.3,h:.25,fontSize:9,color:"50667E",fit:"shrink"});
  }
  if(spec.sources?.length){const slide=deck.addSlide();slide.addText("Sources and notes",{x:.5,y:.5,w:12,h:.7,fontSize:25,bold:true});slide.addText(spec.sources.map(s=>[s.title,s.url,s.note].filter(Boolean).join(" — ")).join("\n\n"),{x:.6,y:1.4,w:12,h:5.5,fontSize:13,fit:"shrink",valign:"top"});}
  return Buffer.from(await deck.write({outputType:"nodebuffer"}) as Buffer);
}
