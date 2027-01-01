// Fake Kaggle responses for demo mode. Nothing leaves the phone.
const T0 = Date.now();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();
const MIN = 60 * 1000;
const H = 60 * MIN;

export const DEMO_ACCOUNTS = [
  { id: 'demo-main', username: 'demo_researcher', key: 'demo', label: 'Main', color: '#20beff' },
  { id: 'demo-alt', username: 'demo_lab', key: 'demo', label: 'Lab', color: '#f0b43c' },
];

function kernels(user) {
  // One run finishes 25 s after the demo opens, so you can see an alert arrive.
  const done = Date.now() - T0 > 25000;
  if (user === 'demo_researcher') {
    return [
      { slug: 'llm-safety-finetune', title: 'LLM safety fine-tune (LoRA)', lastRunTime: new Date(T0 - 48 * MIN).toISOString(), currentVersionNumber: 14, enableGpu: true, isPrivate: true, language: 'python', kernelType: 'notebook', _status: done ? 'COMPLETE' : 'RUNNING' },
      { slug: 'reward-model-eval', title: 'Reward model eval', lastRunTime: iso(12 * MIN), currentVersionNumber: 6, enableGpu: true, isPrivate: true, language: 'python', kernelType: 'notebook', _status: 'QUEUED' },
      { slug: 'data-cleaning', title: 'Data cleaning v2', lastRunTime: iso(3 * H), currentVersionNumber: 9, isPrivate: false, language: 'python', kernelType: 'notebook', _status: 'ERROR', _fail: 'Your notebook tried to allocate more memory than is available. It has restarted.' },
      { slug: 'baseline-xgboost', title: 'Baseline XGBoost', lastRunTime: iso(26 * H), currentVersionNumber: 3, isPrivate: true, language: 'python', kernelType: 'notebook', _status: 'COMPLETE' },
      { slug: 'old-experiment', title: 'Old experiment', lastRunTime: iso(40 * 24 * H), currentVersionNumber: 1, isPrivate: true, language: 'python', kernelType: 'script', _status: 'COMPLETE' },
    ];
  }
  return [
    { slug: 'tpu-pretrain-small', title: 'TPU pretrain (small)', lastRunTime: iso(2 * H), currentVersionNumber: 4, enableTpu: true, isPrivate: true, language: 'python', kernelType: 'notebook', _status: 'CANCEL_ACKNOWLEDGED' },
    { slug: 'eda-competition', title: 'EDA for competition', lastRunTime: iso(5 * 24 * H), currentVersionNumber: 11, isPrivate: false, language: 'python', kernelType: 'notebook', _status: 'COMPLETE' },
  ];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function mockApi(account, method, body) {
  await sleep(150 + Math.random() * 250);
  const list = kernels(account.username);
  if (method === 'ListKernels') {
    return {
      kernels: list.map(({ _status, _fail, ...k }) => ({ ...k, ref: `${account.username}/${k.slug}`, author: account.username, id: k.slug.length * 991 })),
    };
  }
  if (method === 'GetKernelSessionStatus') {
    const k = list.find((x) => x.slug === body.kernelSlug);
    return { status: k ? k._status : 'UNKNOWN', failureMessage: k?._fail || '' };
  }
  if (method === 'GetAcceleratorQuotaStatistics') {
    const used = account.username === 'demo_researcher' ? 21.4 * 3600 : 4.2 * 3600;
    return {
      quotaRefreshTime: new Date(Date.now() + 2.6 * 24 * H).toISOString(),
      gpuQuota: { timeUsed: `${used}s`, totalTimeAllowed: `${30 * 3600}s` },
      tpuQuota: { timeUsed: `${account.username === 'demo_lab' ? 7.5 * 3600 : 0}s`, totalTimeAllowed: `${20 * 3600}s` },
    };
  }
  if (method === 'ListKernelSessionOutput') {
    const k = list.find((x) => x.slug === body.kernelSlug);
    const lines = [
      { stream_name: 'stdout', time: 1.2, data: 'Loading dataset...\n' },
      { stream_name: 'stdout', time: 8.9, data: 'Epoch 1/3  loss=0.812  acc=0.71\n' },
      { stream_name: 'stdout', time: 812.4, data: 'Epoch 2/3  loss=0.544  acc=0.80\n' },
    ];
    if (k?._status === 'ERROR') lines.push({ stream_name: 'stderr', time: 1400.2, data: 'RuntimeError: CUDA out of memory.\n' });
    else lines.push({ stream_name: 'stdout', time: 1620.7, data: 'Epoch 3/3  loss=0.401  acc=0.86\nSaved model to /kaggle/working/model.pt\n' });
    return {
      log: JSON.stringify(lines),
      files: k?._status === 'COMPLETE' ? [{ fileName: 'model.pt', url: '#' }, { fileName: 'submission.csv', url: '#' }] : [],
    };
  }
  throw new Error('Unknown method');
}
