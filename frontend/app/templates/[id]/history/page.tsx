import {readTemplateVersionHistory} from "@/lib/stellar-read";
import TemplateVersionHistory from "@/components/TemplateVersionHistory";
export default async function TemplateHistoryPage({params}:{params:Promise<{id:string}>}){
 const {id}=await params; const templateId=Number(id);
 if(!/^\d+$/.test(id)||!Number.isSafeInteger(templateId)) return <main className="wrap"><h1>Invalid template id</h1></main>;
 let history;
 try{history=await readTemplateVersionHistory(templateId)}catch{return <main className="wrap"><h1>Template version history</h1><p role="alert">Unable to load template history. Refresh the page to retry.</p></main>}
 return <main className="wrap"><h1>Template #{templateId} version history</h1><TemplateVersionHistory history={history}/></main>;
}
