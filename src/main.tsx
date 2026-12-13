import { createRoot } from 'react-dom/client'
import App from './App'
import { enableCampaignSessions,drainCampaignGenerations } from './store/campaignSession'
import { flushAllPendingSaves } from './store/slices/campaignSlice'
import { drainStateSaves } from './store/campaignStateTransport'
import { disposeCampaignSubscriptions } from './services/mods/reactiveReads'
import { inferenceOperationCount, subscribeInferenceOperations } from './services/inference/operationActivity'

enableCampaignSessions({
  revoke: disposeCampaignSubscriptions,
  drain: async id => {
    await drainCampaignGenerations(id)
    if (inferenceOperationCount()) await new Promise<void>(resolve => {
      const unsubscribe = subscribeInferenceOperations(() => {
        if (!inferenceOperationCount()) { unsubscribe(); resolve(); }
      })
    })
    await flushAllPendingSaves()
    await drainStateSaves(id)
  },
})

createRoot(document.getElementById('root')!).render(
  <App />,
)
