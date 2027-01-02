# Python loads this file at the start of every process of the app, also in one that is too old for the tool. So it is written
# for Python 3.6, and loads nothing of the tool before the check.
import os
import sys


def _start():
    # As in rules.ts.
    if not os.environ.get('BUT_WHY_URL') or os.environ.get('NODE_ENV', '').strip().lower() == 'production':
        return
    if sys.version_info < (3, 11):
        text = os.environ.pop('BUT_WHY_OLD_PYTHON', '')      # taken out, so that the processes this one starts do not say it again
        if text and sys.stderr:
            sys.stderr.write(text.replace('{}', '.'.join(str(part) for part in sys.version_info[:3])) + '\n')
        return
    import _but_why.start


try:
    _start()
except Exception:
    pass                                                     # the app goes on without the tool

# From here on everything is as without the tool: this folder is not in the path, and a `sitecustomize` of the app takes the
# place of this one. Without one, Python expects exactly the error that this import then raises.
sys.path[:] = [folder for folder in sys.path if folder != os.path.dirname(__file__)]
del sys.modules['sitecustomize']
import sitecustomize
