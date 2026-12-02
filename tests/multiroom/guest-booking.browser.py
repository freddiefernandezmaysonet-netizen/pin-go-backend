from playwright.sync_api import sync_playwright
from urllib.parse import urlsplit
import os
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_BINARY'),args=['--no-sandbox','--single-process','--disable-gpu'])
 page=b.new_page()
 page.set_default_timeout(8500)
 def route(r):
  u=urlsplit(r.request.url)
  if 'brand' in u.path and '/api/' in u.path: return r.fulfill(json={'ok':True,'data':dict(kind='PIN_GO_STANDARD',displayName='Pin&Go',logoUrl=None,faviconUrl=None,primaryColor=None,onPrimaryColor=None,organizationSlug=None,version=None,poweredByPinGo=True)})
  if '/api/public-booking' in u.path:
   result=r.fetch(url='http://127.0.0.1:4317'+u.path[u.path.index('/api/public-booking'):]+('?' + u.query if u.query else ''))
   if result.status>=400: print('API error',u.path,result.status,result.text()[:180],flush=True)
   return r.fulfill(response=result,headers={**result.headers,'access-control-allow-origin':'*'})
  if u.path.startswith('/api/'): return r.fulfill(json={'ok':False})
  if u.hostname=='127.0.0.1': return r.continue_()
  r.abort()
 page.route('**/*',route)
 page.on('pageerror',lambda e:print('PAGE ERROR',e,flush=True))
 try:
  for rooms,start,end in [(2,'01','03'),(1,'08','10'),(2,'08','10'),(1,'08','10')]:
   page.goto(f'http://127.0.0.1:4188/book/lab/parador?checkIn=2030-06-{start}&checkOut=2030-06-{end}&guests=2')
   if rooms == 2:
    page.get_by_role('button',name='+ Add room').click()
    page.get_by_role('button',name='Remove room').last.click()
    page.get_by_role('button',name='+ Add room').click()
    if start == '01':
     page.locator('.pbe-room-list fieldset').last.get_by_label('Category').select_option(label='Suite · $150.00 / night')
    page.locator('.pbe-room-list fieldset').first.get_by_label('Adults').select_option('1')
    page.locator('.pbe-room-list fieldset').last.get_by_label('Children').select_option('2' if start == '01' else '1')
   if rooms == 2 and start == '08':
    page.get_by_text('These dates are not available. Choose different dates to continue.',exact=True).first.wait_for()
    assert page.locator('#pbe-confirm-dates').is_disabled()
    print('PASS two rooms blocked with only one remaining, before guest information')
    continue
   page.locator('#pbe-confirm-dates').click()
   page.locator('input[name=name]').fill('Lab Guest')
   page.locator('input[name=email]').fill('lab@example.invalid')
   page.locator('.pbe-review-action').click()
   for c in page.locator('input[type=checkbox]:visible').all(): c.check()
   page.locator('button[type=submit]:visible').last.click()
   page.get_by_text('Confirm simulated payment').click()
   page.get_by_text('Your stay is confirmed.',exact=True).or_(page.get_by_text('Tu estadía está confirmada.',exact=True)).wait_for(timeout=20000)
   assert '/booking/success?' in page.url
   print('PASS browser booking through signed webhook')
 except Exception:
  print(page.url,page.locator('body').inner_text()[-2200:]);raise
 finally:b.close()
