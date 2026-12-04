
const { execFileSync } = require('child_process');
const dom = execFileSync(process.argv[2], ['--headless=new','--disable-gpu','--no-sandbox',
  '--virtual-time-budget=20000','--dump-dom', process.argv[3]], {encoding:'utf8', timeout:240000});
const m = /<pre id="R">([\s\S]*?)<\/pre>/.exec(dom);
if (m) {
  console.log(m[1].replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&'));
} else {
  console.log('(无 pre) DOM 长度=' + dom.length);
  const i = dom.indexOf('sessList');
  console.log('sessList 附近: ' + JSON.stringify(dom.slice(Math.max(0,i-100), i + 400)));
}
