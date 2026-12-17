import { captureStateSaveToken } from '../../store/campaignStateTransport';
import { useEffect,useState } from 'react';
import type { NarratorClassification,NarratorOperation,NarratorScope } from '@narrative/engine/contracts/narratorDirection';
import { useAppStore } from '../../store/useAppStore';
import { loadNarratorProjection,executeNarratorOperation,loadNextNarratorPage } from '../../services/narrator/client';
import { useTranslation } from '../../i18n/useTranslation';

export function NarratorControls() {
    const id=useAppStore(s=>s.activeCampaignId);
    return <NarratorCampaignControls key={id ?? 'none'} />;
}
function NarratorCampaignControls() {
    const { t }=useTranslation();
    const id=useAppStore(s=>s.activeCampaignId),view=useAppStore(s=>s.narratorProjection),records=useAppStore(s=>s.narratorRecords),preview=useAppStore(s=>s.narratorPreview),pending=useAppStore(s=>s.narratorPendingRequest),draft=useAppStore(s=>s.draftLifecycle);
    const [open,setOpen]=useState(preview?.campaignId===id),[profile,setProfile]=useState(view?.campaignId===id?view.snapshot?.profile?.text ?? '':''),[text,setText]=useState(preview?.campaignId===id?preview.text:''),[scope,setScope]=useState<NarratorScope>('next-turn'),[classification,setClassification]=useState<NarratorClassification>('narrator-guidance'),[confirmed,setConfirmed]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false);
    const current=view?.campaignId===id?view:null;
    useEffect(()=>{
        if(id) void loadNarratorProjection(id).catch(err=>setError(String(err)));
    },[id]);
    useEffect(()=>useAppStore.subscribe((next,prior)=>{
        const binding=next.draftLifecycle?.narratorBinding,previousBinding=prior.draftLifecycle?.narratorBinding;
        if(next.activeCampaignId===id && next.draftLifecycle?.campaignId===id && binding?.usable && (binding.draftId!==previousBinding?.draftId || binding.digest!==previousBinding?.digest)) {
            void loadNarratorProjection(id!).catch(err=>setError(String(err)));
        }
        const profile=next.narratorProjection?.snapshot?.profile,previous=prior.narratorProjection?.snapshot?.profile;
        if(next.narratorProjection?.campaignId===id && (profile?.id!==previous?.id || profile?.version!==previous?.version)) setProfile(profile?.text ?? '');
        const incoming=next.narratorPreview;
        if(incoming!==prior.narratorPreview && incoming?.campaignId===id) { setText(incoming.text); setScope('next-turn'); setConfirmed(false); setClassification('narrator-guidance'); setOpen(true); }
    }),[id]);
    async function command(operation?:NarratorOperation) {
        if(!id) return;
        setBusy(true); setError('');
        try {
            await executeNarratorOperation(id,operation);
            if(operation?.type==='AddTemporaryDirection') { setText(''); setConfirmed(false); useAppStore.getState().setNarratorPreview(null); }
        } catch(err) { setError(String(err)); } finally { setBusy(false); }
    }
    if(!id) return null;
    return <section className="border border-border rounded p-2 text-sm">
        <button type="button" onClick={()=>setOpen(!open)} aria-expanded={open}>{t('narrator.title')}</button>
        {open && <div className="flex flex-col gap-3 p-2" aria-label={t('narrator.title')}>
            <p>{t('narrator.authority')}</p>
            {error && <p role="alert">{error}</p>}
            <button type="button" disabled={busy} onClick={()=>void loadNarratorProjection(id).catch(err=>setError(String(err)))}>{t('narrator.refresh')}</button>
            {!current?.available ? <p>{t(current?.reason==='canonical-resumption-required'?'narrator.resumeRequired':'narrator.adoptionRequired')}</p> : <>
                <p>{t('narrator.spentPolicy')}</p>
                {draft?.document?.activeSetId && <p>{t('narrator.boundDraft')}</p>}
                <label>{t('narrator.classification')}<select value={classification} onChange={event=>{ setClassification(event.target.value as NarratorClassification); setConfirmed(false); }}>
                    <option value="narrator-guidance">{t('narrator.guidance')}</option><option value="continuity-change">{t('narrator.continuity')}</option>
                </select></label>
                <label><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)} />{t('narrator.confirmNonFictional')}</label>
                <label>{t('narrator.profile')}<textarea maxLength={2000} value={profile} onChange={event=>{ setProfile(event.target.value); setConfirmed(false); }} /></label>
                <button type="button" disabled={busy || Boolean(pending?.campaignId===id)} onClick={()=>void command({ type:'SetNarratorProfile',text:profile,classification,confirmedNonFictional:confirmed })}>{t('narrator.saveProfile')}</button>
                {current.importPreview && <div><p>{t('narrator.importPreview')} ({current.importPreview.body_hash})</p><pre className="whitespace-pre-wrap">{current.importPreview.text}</pre><button type="button" onClick={()=>{ setProfile(current.importPreview!.text); setConfirmed(false); }}>{t('narrator.reviewProfile')}</button></div>}
                <label>{t('narrator.temporary')}<textarea maxLength={800} value={text} onChange={event=>{ setText(event.target.value); setConfirmed(false); }} /></label>
                <label>{t('narrator.scope')}<select value={scope} onChange={event=>setScope(event.target.value as NarratorScope)}>{(['next-turn','scene','session'] as const).map(value=><option key={value} value={value}>{t(`narrator.scope.${value}`)}</option>)}</select></label>
                <button type="button" disabled={busy || !text.trim() || Boolean(pending?.campaignId===id)} onClick={()=>void command({ type:'AddTemporaryDirection',text,scope,classification,confirmedNonFictional:confirmed })}>{t('narrator.add')}</button>
                <div className="flex gap-3"><button type="button" disabled={busy} onClick={()=>void command({ type:'BeginNarratorScene' })}>{t('narrator.newScene')}</button><button type="button" disabled={busy} onClick={()=>void command({ type:'EndNarratorSession' })}>{t('narrator.endSession')}</button></div>
                <h3>{t('narrator.active')}</h3>
                {current.snapshot?.directions.map(row=><div key={row.id}><p>{row.text} — {t(`narrator.scope.${row.scope}`)}</p><button type="button" disabled={busy} onClick={()=>void command({ type:'ExpireDirection',directionId:row.id,expectedRowVersion:row.version })}>{t('narrator.remove')}</button></div>)}
                <h3>{t('narrator.pending')}</h3><p>{t('narrator.pendingExplanation')}</p>
                <button type="button" disabled={busy} onClick={()=>void loadNextNarratorPage(id,true).catch(err=>setError(String(err)))}>{t('narrator.morePending')}</button>
                {records.filter(row=>row.kind==='continuity-request' && row.status==='pending').map(row=><div key={row.id}><p>{row.text}</p><p>{row.confirmation?t('narrator.confirmedPending'):t('narrator.unconfirmedPending')}</p><button type="button" disabled={busy} onClick={()=>void command({ type:'ConfirmContinuityRequest',directionId:row.id,expectedRowVersion:row.version })}>{t('narrator.confirmPending')}</button><button type="button" disabled={busy} onClick={()=>void command({ type:'DismissContinuityRequest',directionId:row.id,expectedRowVersion:row.version })}>{t('narrator.dismiss')}</button><button type="button" disabled>{t('narrator.applyUnavailable')}</button></div>)}
                <details><summary>{t('narrator.audit')}</summary>{records.map(row=><p key={row.id}>{row.text} — {t(`narrator.status.${row.status}`)}</p>)}<button type="button" disabled={busy} onClick={()=>void loadNextNarratorPage(id).catch(err=>setError(String(err)))}>{t('narrator.moreAudit')}</button></details>
            </>}
            <p>{t('narrator.defaults')}</p><details><summary>{t('narrator.legacySettings')}</summary><LegacyNarratorSources /></details>
            {pending?.campaignId===id && <div><p>{t('narrator.pendingRetry')}</p><button type="button" disabled={busy} onClick={()=>void command()}>{t('narrator.retry')}</button><button type="button" disabled={busy} onClick={()=>useAppStore.getState().setNarratorPendingRequest(null)}>{t('narrator.clearRequest')}</button></div>}
        </div>}
    </section>;
}
function LegacyNarratorSources() {
    const context=useAppStore(s=>s.context);
    const id=useAppStore(s=>s.activeCampaignId),token=id?captureStateSaveToken(id):undefined;
    return <pre className="whitespace-pre-wrap">{JSON.stringify({ source:'legacy-context/read-only',sourceVersion:token?.stateVersion ?? 'legacy-unversioned-read-only',rulesRaw:context.rulesRaw,canonState:context.canonState,starter:context.starter,continuePrompt:context.continuePrompt,sceneNote:context.sceneNote,worldVibe:context.worldVibe },null,2)}</pre>;
}
