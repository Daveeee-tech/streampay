"use client";
import { useState } from "react";
import { Account, Asset, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { Sep24WithdrawalFlow, decimalToSmallestUnits } from "@/lib/sep24-withdrawal";
import { HORIZON_URL } from "@/lib/trustline-chain";
import { useT } from "@/lib/i18n/provider";

export default function Sep24WithdrawalPanel({streamId,address,assetCode,assetIssuer,decimals,signTransaction}:{streamId:string;address:string;assetCode?:string;assetIssuer?:string;decimals?:number;signTransaction:(xdr:string)=>Promise<string>}) {
  const t=useT();
  const [homeDomain,setHomeDomain]=useState(process.env.NEXT_PUBLIC_ANCHOR_HOME_DOMAIN||"");
  const [token,setToken]=useState("");
  const [amount,setAmount]=useState(""); const [issuer,setIssuer]=useState(assetIssuer||"");
  const [msg,setMsg]=useState("");
  const [busy,setBusy]=useState(false);
  if(!assetCode||decimals===undefined) return null;
  const flow=()=>new Sep24WithdrawalFlow({streamId,homeDomain:homeDomain.trim(),account:address,assetCode,...(issuer?{assetIssuer:issuer}:{}) ,decimals,getAuthToken:()=>token||undefined,openWindow:(u,tg,f)=>window.open(u,tg,f)});
  async function balance(){const r=await fetch(`${HORIZON_URL}/accounts/${address}`); if(!r.ok) throw new Error("account"); const a=await r.json(); const b=(a.balances||[]).find((x:{asset_type?:string;asset_code?:string;asset_issuer?:string;balance?:string})=> assetCode==="XLM"?x.asset_type==="native":x.asset_code===assetCode&&x.asset_issuer===issuer); return {has:!!b,bal:b?decimalToSmallestUnits(String(b.balance),decimals!):0n,seq:a.sequence};}
  async function start(){setBusy(true);try{const amt=decimalToSmallestUnits(amount,decimals!);const b=await balance();const s=await flow().initiate({amount:amt,availableBalance:b.bal,hasTrustline:b.has});setMsg(`${s.state} ${s.transactionId||""}`);}catch(e){setMsg(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
  async function pay(){setBusy(true);try{const s=await flow().submitAnchorPayment({payerAccount:address,submitPayment:async(ins)=>{const b=await balance();const asset=ins.assetCode==="XLM"?Asset.native():new Asset(ins.assetCode,ins.assetIssuer!);const tx=new TransactionBuilder(new Account(address,b.seq),{fee:"100",networkPassphrase:process.env.NEXT_PUBLIC_NETWORK==="PUBLIC"?Networks.PUBLIC:Networks.TESTNET}).addOperation(Operation.payment({destination:ins.destination,asset,amount:ins.amountDecimal})).addMemo(ins.memo).setTimeout(180).build();const signed=await signTransaction(tx.toXDR());const r=await fetch(`${HORIZON_URL}/transactions`,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({tx:signed})});const j=await r.json();if(!r.ok||!j.hash)throw new Error(j.title||"submit failed");return{hash:j.hash};}});setMsg(`${s.state} ${s.stellarTxHash||""}`);}catch(e){setMsg(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
  return <section className="card"><h2>{t("sep24.title")}</h2><p className="muted">{t("sep24.help")}</p>
  <label>{t("sep24.domain")}<input value={homeDomain} onChange={e=>setHomeDomain(e.target.value)} /></label>
  <label>{t("sep24.token")}<input type="password" value={token} onChange={e=>setToken(e.target.value)} autoComplete="off"/></label>
  <label>{t("sep24.issuer")}<input value={issuer} onChange={e=>setIssuer(e.target.value)} /></label><label>{t("sep24.amount")} ({assetCode})<input value={amount} onChange={e=>setAmount(e.target.value)} inputMode="decimal"/></label>
  <div style={{display:"flex",gap:8}}><button disabled={busy||!homeDomain||!token||!amount} onClick={()=>void start()}>{t("sep24.start")}</button><button disabled={busy||!homeDomain||!token} onClick={()=>void pay()}>{t("sep24.pay")}</button></div>
  {msg&&<p role="status">{msg}</p>}</section>;
}
