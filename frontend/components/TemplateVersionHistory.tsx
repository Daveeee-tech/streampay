"use client";
import {useEffect,useState} from "react";
import {formatAmount} from "@/lib/format";
import type {TemplateVersionHistoryEntry} from "@/lib/stellar-read";
import {fetchAssetMeta} from "@/lib/stellar";
type History={latestVersion:number;entries:TemplateVersionHistoryEntry[];gaps:number[]};
function duration(value: string) {
  if (!/^\\d+$/.test(value)) return "Unavailable";
  const s = BigInt(value), d = s / 86400n, h = s % 86400n / 3600n;
  const m = s % 3600n / 60n, sec = s % 60n;
  return [d ? d + "d" : null, h ? h + "h" : null, m ? m + "m" : null, sec ? sec + "s" : null].filter(Boolean).join(" ") || "0s";
}
function createdAt(value: string) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return "Unavailable";
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "Unavailable" : date.toLocaleString();
}
const fields:[keyof TemplateVersionHistoryEntry,string][]=[["token","Token"],["durationSeconds","Duration"],["cancelable","Cancelable"],["useOracle","Oracle"],["minDeposit","Minimum deposit"],["maxDeposit","Maximum deposit"]];
export default function TemplateVersionHistory({history}:{history:History}){
 const [meta,setMeta]=useState<Record<string,{code:string;decimals:number}>>({});
 useEffect(()=>{let live=true;Promise.all([...new Set(history.entries.map(x=>x.token))].map(async token=>{try{return [token,await fetchAssetMeta(token)] as const}catch{return [token,null] as const}})).then(rows=>{if(live)setMeta(Object.fromEntries(rows.filter(x=>x[1])))});return()=>{live=false}},[history.entries]);
 const label=(entry:TemplateVersionHistoryEntry,key:keyof TemplateVersionHistoryEntry)=>{const value=entry[key];if(key==="durationSeconds")return duration(String(value));if(key==="minDeposit"||key==="maxDeposit"){const m=meta[entry.token];return m?formatAmount(String(value),m.decimals)+" "+m.code:String(value)+" smallest units"}if(key==="token")return String(value);return String(value)};
 return <section aria-label="Template version history"><p>Latest version: {history.latestVersion||"Unavailable"}. Showing up to 25 newest versions.</p>
 {history.gaps.length>0&&<p role="alert">Missing or unreadable versions: {history.gaps.join(", ")}. Diffs are not calculated across gaps.</p>}
 {history.entries.length===0?<p>No readable versions were returned. Retry after checking the Soroban RPC.</p>:<ol>{history.entries.map((entry,index)=>{const previous=history.entries[index+1];const consecutive=previous&&previous.version===entry.version-1;const changes=consecutive?fields.filter(([key])=>entry[key]!==previous[key]):[];return <li key={entry.version}><h2>Version {entry.version}</h2><p>Created at: {createdAt(entry.createdAt)}</p>{!previous?<p>Previous version is outside the loaded history window.</p>:!consecutive?<p role="note">Cannot compare with version {previous.version}: one or more versions are missing.</p>:changes.length===0?<p>No parameter changes.</p>:<ul>{changes.map(([key,name])=><li key={key}><strong>{name}:</strong> {label(previous,key)} → {label(entry,key)}{key==="token"?" (asset changed)":""}</li>)}</ul>}<details><summary>All parameters</summary><dl>{fields.map(([key,name])=><div key={key}><dt>{name}</dt><dd>{label(entry,key)}</dd></div>)}</dl></details></li>})}</ol>}</section>
}
