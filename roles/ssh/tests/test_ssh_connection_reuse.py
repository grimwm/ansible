"""SSH connection reuse in the ssh role.

Runs the role against a throwaway HOME under ~/tmp, never the real one.
Run with `make test`.
"""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
SCRATCH = Path.home() / "tmp"

HOSTS_YML = "- alias: web\n  hostname: server.example.com\n  user: jdoe\n"
USER_CONFIG = "Host mine\n    HostName mine.example.com\n"
ENABLE = ("-e", "ssh_client_reuse_connections=true")


class ConnectionReuseTest(unittest.TestCase):
    def setUp(self):
        SCRATCH.mkdir(exist_ok=True)
        self.home = Path(tempfile.mkdtemp(prefix="ssh-role-", dir=SCRATCH))
        self.addCleanup(shutil.rmtree, self.home)
        self.ssh = self.home / ".ssh"
        self.config = self.ssh / "config"
        self.reuse = self.ssh / "config.d" / "connection-reuse.conf"
        self.hosts = self.ssh / "config.d" / "hosts.conf"
        self.playbook = self.home / "play.yml"
        self.playbook.write_text(
            "- hosts: localhost\n  connection: local\n  roles: [ssh]\n"
        )

    def provision(self, *args):
        env = dict(
            os.environ,
            HOME=str(self.home),
            TMPDIR=str(self.home),
            ANSIBLE_CONFIG=str(REPO / "ansible.cfg"),
            ANSIBLE_ROLES_PATH=str(REPO / "roles"),
            ANSIBLE_HOME=str(self.home / ".ansible"),
            ANSIBLE_LOCAL_TEMP=str(self.home / ".ansible" / "tmp"),
        )
        result = subprocess.run(
            ["ansible-playbook", "-i", "localhost,", str(self.playbook), *args],
            env=env,
            cwd=self.home,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def write_user_config(self):
        self.ssh.mkdir(mode=0o700)
        self.config.write_text(USER_CONFIG)

    def write_hosts_list(self):
        path = self.home / ".config" / "workstation" / "ssh_hosts.yml"
        path.parent.mkdir(parents=True)
        path.write_text(HOSTS_YML)
        return path

    def effective(self, host):
        out = subprocess.run(
            ["ssh", "-G", "-F", str(self.config), host],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        return dict(line.split(" ", 1) for line in out.splitlines() if " " in line)

    def test_disabled_by_default_changes_nothing(self):
        self.write_user_config()
        self.provision()
        self.assertEqual(self.config.read_text(), USER_CONFIG)
        self.assertFalse(self.reuse.exists())
        self.assertFalse((self.ssh / "cm").exists())

    def test_enabled_without_hosts_applies_to_every_host(self):
        self.write_user_config()
        self.provision(*ENABLE)
        for host in ("mine", "other.example.com"):
            options = self.effective(host)
            self.assertEqual(options["controlmaster"], "auto")
            self.assertEqual(options["controlpersist"], "600")
            self.assertEqual(options["serveraliveinterval"], "30")
            self.assertEqual(options["serveralivecountmax"], "3")
        self.assertIn("ControlPath ~/.ssh/cm/%C", self.reuse.read_text())
        self.assertEqual((self.ssh / "cm").stat().st_mode & 0o777, 0o700)
        self.assertNotIn("hosts.conf", self.config.read_text())
        self.assertTrue(self.config.read_text().endswith(USER_CONFIG))
        self.assertIn("changed=0", self.provision(*ENABLE))

    def test_settings_are_overridable(self):
        self.provision(
            *ENABLE,
            "-e", "ssh_client_control_persist=1m",
            "-e", "ssh_client_server_alive_interval=5",
            "-e", "ssh_client_server_alive_count_max=7",
        )
        options = self.effective("anything")
        self.assertEqual(options["controlpersist"], "60")
        self.assertEqual(options["serveraliveinterval"], "5")
        self.assertEqual(options["serveralivecountmax"], "7")

    def test_hosts_can_be_kept_off_shared_connections(self):
        self.provision(*ENABLE, "-e", '{"ssh_client_reuse_hosts": "* !bastion"}')
        self.assertEqual(self.effective("web")["controlmaster"], "auto")
        self.assertEqual(self.effective("bastion")["controlmaster"], "false")
        self.assertNotIn("controlpath", self.effective("bastion"))

    def test_disabling_keeps_the_hosts(self):
        self.write_user_config()
        self.write_hosts_list()
        self.provision()
        before = self.config.read_text()
        self.provision(*ENABLE)
        self.assertEqual(self.effective("web")["controlmaster"], "auto")
        self.assertEqual(self.effective("web")["user"], "jdoe")
        self.provision()
        self.assertEqual(self.config.read_text(), before)
        self.assertFalse(self.reuse.exists())
        self.assertIn("changed=0", self.provision())

    def test_disabling_without_hosts_removes_the_block(self):
        self.write_user_config()
        self.provision(*ENABLE)
        self.provision()
        self.assertEqual(self.config.read_text().strip(), USER_CONFIG.strip())
        self.assertFalse(self.reuse.exists())
        self.assertIn("changed=0", self.provision())

    def test_hosts_written_earlier_stay_included_when_the_list_is_gone(self):
        path = self.write_hosts_list()
        self.provision()
        path.unlink()
        self.provision(*ENABLE)
        self.assertEqual(self.effective("web")["user"], "jdoe")
        self.provision()
        self.assertEqual(self.effective("web")["user"], "jdoe")
        self.assertNotIn("connection-reuse", self.config.read_text())

    def test_block_below_a_host_line_moves_to_the_top(self):
        self.write_user_config()
        self.provision(*ENABLE)
        self.config.write_text(USER_CONFIG + self.config.read_text().replace(USER_CONFIG, ""))
        self.provision(*ENABLE)
        self.assertEqual(self.effective("other.example.com")["controlmaster"], "auto")

    def test_a_file_the_role_did_not_write_is_left_alone(self):
        self.reuse.parent.mkdir(parents=True)
        self.reuse.write_text("# mine\n")
        self.provision()
        self.assertEqual(self.reuse.read_text(), "# mine\n")

    def test_enabling_backs_up_a_file_the_role_did_not_write(self):
        self.reuse.parent.mkdir(parents=True)
        self.reuse.write_text("# mine\n")
        self.provision(*ENABLE)
        self.provision(*ENABLE, "-e", "ssh_client_control_persist=1m")
        kept = self.ssh / "connection-reuse.conf.pre-ansible"
        self.assertEqual(kept.read_text(), "# mine\n")
        self.assertEqual(list(self.reuse.parent.iterdir()), [self.reuse])


if __name__ == "__main__":
    unittest.main()
