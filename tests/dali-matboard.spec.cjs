const {test,expect}=require('@playwright/test');
for(const width of [390,1280]) test('catalog CRUD search persistence and export '+width,async({page})=>{
await page.setViewportSize({width,height:844});
await page.goto('http://127.0.0.1:8765/pages/dali-matboard-catalog.html');
await expect(page.locator('#count')).toContainText('總計 0');
await page.getByRole('button',{name:'儲存',exact:true}).click();
await expect(page.locator('#status')).toContainText('至少');
await page.locator('[name=code]').fill('TEST-ONLY');
await page.locator('[name=name]').fill('測試資料');
await page.getByRole('button',{name:'儲存',exact:true}).click();
await expect(page.locator('#count')).toContainText('總計 1');
await page.getByRole('button',{name:'編輯',exact:true}).click();
await page.locator('[name=name]').fill('修正測試');
await page.getByRole('button',{name:'儲存',exact:true}).click();
await page.reload();
await expect(page.locator('#list')).toContainText('修正測試');
await page.locator('#q').fill('not-found');
await expect(page.locator('#count')).toContainText('顯示 0');
await page.locator('#q').fill('TEST-ONLY');
await expect(page.locator('#count')).toContainText('顯示 1');
const download=page.waitForEvent('download');
await page.getByRole('button',{name:'匯出本機 JSON 備份'}).click();
expect((await download).suggestedFilename()).toBe('dali-matboard.json');
expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
});
test('batch import skips duplicate codes and persists records',async({page})=>{await page.goto('http://127.0.0.1:8765/pages/dali-matboard-catalog.html');await page.locator('#import').setInputFiles({name:'test.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify([{code:'TEST-A',name:'原始測試'},{code:'test-a',name:'不可覆蓋'},{code:'TEST-B',name:'第二筆'}]))});await expect(page.locator('#import-status')).toContainText('新增 2 筆，略過 1 筆');await page.reload();await expect(page.locator('#count')).toContainText('總計 2');await expect(page.locator('#list')).not.toContainText('不可覆蓋');await page.locator('#import').setInputFiles({name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{}')});await expect(page.locator('#import-status')).toContainText('匯入失敗');await expect(page.locator('#count')).toContainText('總計 2');});

test('combined catalog filters and reset',async({page})=>{await page.goto('http://127.0.0.1:8765/pages/dali-matboard-catalog.html');await page.locator('#import').setInputFiles({name:'filters.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify([{code:'TEST-1',series:'A',color:'白',texture:'平滑',stock:'現貨'},{code:'TEST-2',series:'A',color:'黑',texture:'平滑',stock:'現貨'},{code:'TEST-3',series:'B',color:'白',texture:'紋理',stock:'訂購'}]))});await expect(page.locator('#count')).toContainText('總計 3');await page.locator('[data-filter=series]').selectOption('A');await expect(page.locator('#count')).toContainText('顯示 2');await page.locator('[data-filter=color]').selectOption('白');await expect(page.locator('#count')).toContainText('顯示 1');await expect(page.locator('#list')).toContainText('TEST-1');await page.locator('#clear-filters').click();await expect(page.locator('#count')).toContainText('顯示 3');});
