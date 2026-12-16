from pathlib import Path
import re,sys
p=Path(sys.argv[1]);s=p.read_text()
models=("AuthFactor","MfaChallenge","SecurityEvent","TrustedDevice","AuthSession")
for model in models:
 pattern=rf'(^model {model} \{{\n)([\s\S]*?)(^\}})'
 found=list(re.finditer(pattern,s,re.M))
 if len(found)!=1:raise SystemExit(f"Missing or duplicate {model} in disposable schema")
 def add(m):
  fields,n=re.subn(r'^(\s*id\s+String\s+@id)(?![^\n]*@default)',r'\1 @default(cuid())',m[2],flags=re.M)
  if n!=1:raise SystemExit(f"Expected one client-generated ID in {model}")
  fields=re.sub(r'^(\s*updatedAt\s+DateTime)(?![^\n]*@updatedAt)',r'\1 @updatedAt',fields,flags=re.M)
  return m[1]+fields+m[3]
 s=re.sub(pattern,add,s,flags=re.M)
p.write_text(s)
