import type { ComponentProps } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { transferredAssetUrl,canonicalAssetUrl } from '../../services/turn/drafts/assetAliases';

const empty: Readonly<Record<string, string>> = Object.freeze({});
function useAssetView() {
    return useAppStore(state => state.draftLifecycle?.campaignId === state.activeCampaignId
        ? state.draftLifecycle : null);
}
function assetUrl(value:string,view:ReturnType<typeof useAssetView>) {
    const transferred=transferredAssetUrl(value,view?.document?.storageGuard?.assetAliases ?? empty);
    if(view?.binding==='canonical-lifecycle-v1' && view.saveToken?.format==='canonical-state-save-token-v1') return canonicalAssetUrl(transferred,view.campaignId,view.saveToken.storage);
    if(view?.saveToken?.format==='legacy-state-save-token-v1' && view.saveToken.binding==='adopted-legacy-storage-v1') return canonicalAssetUrl(transferred,view.campaignId,{ storageToken:view.saveToken.storageToken });
    return transferred;
}
export function CampaignAssetImage({ src, node, ...props }: ComponentProps<'img'> & { node?: unknown }) {
    void node;
    const view = useAssetView();
    return <img {...props} src={typeof src === 'string' ? assetUrl(src,view) : src} />;
}
export function CampaignAssetLink({ href, ...props }: ComponentProps<'a'>) {
    const view = useAssetView();
    return <a {...props} href={href ? assetUrl(href,view) : href} />;
}
