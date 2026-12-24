import multiprocessing
import sys
import traceback

if __name__ == "__main__":
    # Required on Windows
    multiprocessing.freeze_support()
    try:
        from fisheye_ui.app import main

        main()
    except Exception:
        # A windowed PyInstaller program (console=False in the spec) shows
        # its own error box for an uncaught exception and stays alive until
        # someone closes it. The desktop app is waiting for this process to
        # answer or to exit, so print the error for the app's log and exit.
        traceback.print_exc()
        sys.exit(1)
