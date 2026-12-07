// Extra Electron switches for headless CI, such as --ozone-platform=headless.
export const electronArgs=(process.env.NUTTYPE_ELECTRON_ARGS||"").split(/\s+/).filter(Boolean);
export async function electronHub(app){
  await app.firstWindow();
  const until=Date.now()+30000;
  while(Date.now()<until){
    const page=app.windows().find(page=>/\/index\.html$/.test(page.url()));
    if(page){await page.waitForLoadState();return page;}
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error(`NutType hub did not open. Windows: ${app.windows().map(page=>page.url()).join(', ')}`);
}
