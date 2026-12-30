import json, unittest
from types import SimpleNamespace
from unittest.mock import patch
from connections import connection_state, call_claude, clean_env

class ConnectionTests(unittest.TestCase):
 def test_dot_not_codex(self):
  x=connection_state("GPT")
  self.assertEqual(x["native_status"],"dot_manual")
  self.assertFalse(x["launch_available"])
 def test_claude_status_no_credentials(self):
  with patch("connections.claude_path",return_value="/path/claude"):
   fake=lambda *a,**k:SimpleNamespace(stdout='{"loggedIn":false,"authMethod":"none","token":"fake"}',returncode=0)
   x=connection_state("Claude",fake)
   self.assertEqual(x["oauth_status"],"signed_out")
   self.assertNotIn("token",json.dumps(x))
 def test_mock_claude_no_tools(self):
  calls=[]
  def run(args,**kwargs):
   calls.append((args,kwargs))
   if "status" in args: return SimpleNamespace(stdout='{"loggedIn":true,"authMethod":"oauth"}',returncode=0)
   return SimpleNamespace(stdout='{"result":"mock only","modelUsage":{"test-model":{}},"is_error":false}',returncode=0)
  with patch("connections.claude_path",return_value="/path/claude"):
   text,model=call_claude("synthetic",run)
  self.assertEqual(text,"mock only")
  self.assertIn("--tools",calls[1][0]);self.assertEqual(calls[1][0][calls[1][0].index("--tools")+1],"")
  self.assertNotIn("ANTHROPIC_API_KEY",calls[1][1]["env"])
 def test_grok_bot_not_grok_build(self):
  x=connection_state("Grok");self.assertEqual(x["display_name"],"Grok Bot")
  self.assertEqual(x["oauth_status"],"not_configured")
if __name__=="__main__": unittest.main()
