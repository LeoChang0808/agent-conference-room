"""Shared keyed message catalogs for browser UI and Markdown exports."""
import json
import re
from pathlib import Path
CATALOG=json.loads((Path(__file__).parent/'locales'/'messages.json').read_text(encoding='utf-8'))
def locale_of(value):
    return value if isinstance(value,str) and value in CATALOG else 'zh-TW'
def tr(locale,key,**args):
    value=CATALOG[locale_of(locale)].get(key,CATALOG['zh-TW'].get(key,key))
    return re.sub(r'\{([a-zA-Z]\w*)\}',lambda m:str(args[m.group(1)]) if m.group(1) in args else m.group(0),value)
