import { TrimApp } from '@trimjs/web-app';

const sdk = new TrimApp();
const groups = ['myFiles', 'otherShare', 'favorites', 'external', 'remote', 'team'];
const callbackPath = '/app/tingyu/callback.html';
const stateKey = 'tingyu:folder-request';
const eventName = 'tingyu:folder-result';

export const isCallback = location.pathname === callbackPath;

export function finishFolderAccess() {
  const result = sdk.parseAppAuthCallback(location.href);
  history.replaceState(null, '', callbackPath);
  let message = '请返回听屿，点击「刷新曲库」查看已授权的文件夹。';
  if (result.state && result.state === sessionStorage.getItem(stateKey) &&
      (!result.appName || result.appName === 'tingyu') && (!result.method || result.method === 'pickSharedFile')) {
    sessionStorage.removeItem(stateKey);
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({type:eventName, state:result.state, status:result.status}, location.origin);
      window.close();
    }
    if (result.status === 'cancel') message = '已取消选择，可以关闭此窗口。';
    if (result.status === 'error') message = '未完成授权，请使用飞牛管理员账号重试。';
  }
  document.getElementById('app').textContent = message;
}

export function listenForFolders(onFinish) {
  function handle(event) {
    const data = event.data;
    if (event.origin !== location.origin || data?.type !== eventName || !data.state ||
        data.state !== sessionStorage.getItem(stateKey)) return;
    sessionStorage.removeItem(stateKey);
    onFinish(data.status);
  }
  window.addEventListener('message', handle);
  return () => window.removeEventListener('message', handle);
}

export async function pickFolders() {
  await sdk.ready();
  if (!sdk.isStandaloneWeb) {
    const result = await sdk.pickSharedFile({
      title:'选择 NAS 音乐文件夹', okText:'授权给听屿', sidebarGroup:groups, creatable:false,
    });
    if (result && result.code !== 0) throw new Error('飞牛未授予目录访问权限。');
    return result?.data?.length ? 'success' : 'cancel';
  }
  // The NAS can be opened over LAN HTTP where crypto.randomUUID isn't available.
  const state = Array.from(crypto.getRandomValues(new Uint8Array(20)), v => v.toString(16).padStart(2,'0')).join('');
  sessionStorage.setItem(stateKey, state);
  await sdk.openAppAuth('pickSharedFile', {
    appName:'tingyu', sidebarGroup:groups, redirectUri:callbackPath, state,
  }, { target:'_blank', features:'width=800,height=680' });
  return 'pending';
}
