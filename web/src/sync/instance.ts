import { apiClient } from '../api/client';
import { SyncEngine } from './engine';

/** Single shared SyncEngine instance for the whole app to avoid concurrent sync races. */
export const syncEngine = new SyncEngine({
  push: (payload) =>
    apiClient.request('/api/sync/push', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  pull: (since) => apiClient.request(`/api/sync/pull?since=${since}`),
});
