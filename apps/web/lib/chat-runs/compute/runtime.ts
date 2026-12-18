// Only these fixed programs are invoked by the Sandbox SDK. The supplied file
// is data to the launcher. A fresh PID namespace is destroyed before the
// trusted renderer opens the process output. No guest pathname is read back.
export const LAUNCH = String.raw`set -eu
umask 022
cpu=8
if [ "$#" -gt 1 ]; then cpu="$2"; fi
case "$cpu" in ''|*[!0-9]*) exit 125 ;; esac
cd /vercel
mkdir -p /job
mount -t tmpfs -o size=16m,nr_inodes=512,nodev,nosuid tmpfs /job
mkdir /job/usr /job/dev /job/work /job/tmp
mount --bind /usr /job/usr
mount -o remount,bind,ro,nosuid,nodev /job/usr
for dir in bin sbin lib lib64; do ln -s usr/"$dir" /job/"$dir"; done
chmod 1777 /job/tmp
for dev in null zero urandom; do
  touch /job/dev/"$dev"
  mount --bind /dev/"$dev" /job/dev/"$dev"
done
cp /vercel/inputs.json /vercel/main.* /job/work/
for file in /vercel/input-*; do
  if [ -f "$file" ]; then cp "$file" /job/work/; fi
done
chmod 0444 /job/work/*
cd /job/work
case "$1" in
  py) set -- /usr/bin/python3 -I -B /work/main.py ;;
  js) set -- /usr/local/bin/node --max-old-space-size=192 --no-addons /work/main.js ;;
  *) exit 125 ;;
esac
exec /usr/bin/prlimit --core=0 --cpu="$cpu" --fsize=524288 --nofile=64 --nproc=32 --stack=8388608 \
  /usr/bin/chroot /job /usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs \
    --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp LANG=C.UTF-8 \
  /bin/sh -c 'cd /work && exec "$@"' job "$@"
`;

// Both stdout and stderr are captured outside the guest root. The parent's
// timeout is independent of the process's own limits. Large/binary logs fail
// closed. The SDK never streams untrusted output into runtime logs. A long job
// passes its wall limit as a third argument, which is also its CPU limit;
// without it the limits stay 12 s wall and 8 s CPU.
export const SUPERVISE = String.raw`import json, os, subprocess, sys
from pathlib import Path

timeout = int(sys.argv[3]) if len(sys.argv) > 3 else 12
cpu = [str(timeout)] if len(sys.argv) > 3 else []
with open('job.out','wb') as out, open('job.err','wb') as err:
    child = subprocess.Popen([
        '/usr/bin/unshare','--mount','--net','--pid','--fork','--kill-child',
        '/bin/sh','/vercel/launch.sh',sys.argv[1]
    ] + cpu, stdin=subprocess.DEVNULL, stdout=out, stderr=err, close_fds=True)
    try:
        code = child.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
        code = 124

limit = 8192
report = sys.argv[2] != 'none'
stdout = Path('job.out').read_bytes()
stderr = Path('job.err').read_bytes()
large = len(stderr)>limit or len(stdout)>(500000 if report else limit)
result = dict(exitCode=code, oversized=large,
              stdout='' if report or large else stdout.decode('utf-8'),
              stderr='' if large else stderr.decode('utf-8'))
if code==0 and report and not large:
    subprocess.run(['/usr/bin/python3','-I','-B','/vercel/render.py',sys.argv[2]], check=True,
                   timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
Path('receipt.json.tmp').write_text(json.dumps(result,ensure_ascii=True))
os.replace('receipt.json.tmp','receipt.json')
`;

// The worker supplies only a calculation descriptor. All data, including
// numeric results, must come from the actual saved program. An independent
// TypeScript reader checks the resulting file in full, including cached values.
export const RENDER = String.raw`import csv, json, math, sys
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

def check(condition):
    if not condition:
        raise ValueError()

def cell(value):
    check(type(value) in (int,float,str))
    if type(value) is float:
        check(math.isfinite(value))
    s=str(value)
    check(len(s)<=4096)
    return s

with open('job.out','r',encoding='utf-8') as raw:
    rows=json.load(raw)
check(isinstance(rows,list) and 1<=len(rows)<=1000)
for row in rows:
    check(isinstance(row,list) and 1<=len(row)<=26)
check(sum(map(len,rows))<=10000)
rows=[[cell(v) for v in row] for row in rows]

if sys.argv[1]=='csv':
    with open('report','w',encoding='utf-8',newline='') as dst:
        csv.writer(dst,quoting=csv.QUOTE_ALL).writerows(rows)
    sys.exit(0)

spec=json.load(open('report.json'))
numbers=set(spec['numericCells'])
source_formulas=spec['sourceFormulas']
calc=spec.get('calculation')
total=spec.get('totalColumn')
last=len(rows)-(1 if total else 0)

def addr(c,r):
    return chr(64+c)+str(r)

def xml_cell(c,r,s):
    key=addr(c,r)
    formula=source_formulas.get(key,'')
    if total and r==last+1 and c==total:
        formula='SUM('+addr(c,2)+':'+addr(c,last)+')'
    if calc and 1<r<=last and c==len(rows[0]):
        formula=addr(calc['left'],r)+calc['operator']+addr(calc['right'],r)
    if formula or key in numbers:
        f='<f>'+escape(formula)+'</f>' if formula else ''
        return '<c r="'+key+'">'+f+'<v>'+escape(s)+'</v></c>'
    return '<c r="'+key+'" t="inlineStr"><is><t xml:space="preserve">'+escape(s).replace('\r','&#13;')+'</t></is></c>'

base='http://schemas.openxmlformats.org/'
ns=base+'spreadsheetml/2006/main'
rel=base+'officeDocument/2006/relationships'
package=base+'package/2006/'
types='application/vnd.openxmlformats-officedocument.spreadsheetml.'
def links(kind,path):
    return '<Relationships xmlns="'+package+'relationships"><Relationship Id="rId1" Type="'+rel+'/'+kind+'" Target="'+path+'"/></Relationships>'

def add(path,xml):
    info=ZipInfo(path,(2020,1,1,0,0,0))
    archive.writestr(info,xml.encode('utf-8'),compress_type=ZIP_DEFLATED)

with ZipFile('report','w') as archive:
    add('[Content_Types].xml','<Types xmlns="'+package+'content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="'+types+'sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="'+types+'worksheet+xml"/></Types>')
    add('_rels/.rels',links('officeDocument','xl/workbook.xml'))
    add('xl/_rels/workbook.xml.rels',links('worksheet','worksheets/sheet1.xml'))
    add('xl/workbook.xml','<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets>'
        '<sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>')
    body=''.join('<row r="'+str(r)+'">'+''.join(xml_cell(c,r,s) for c,s in enumerate(row,1))+'</row>'
                 for r,row in enumerate(rows,1))
    add('xl/worksheets/sheet1.xml','<worksheet xmlns="'+ns+'"><sheetData>'+body+'</sheetData></worksheet>')
`;
