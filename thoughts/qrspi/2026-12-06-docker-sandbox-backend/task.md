# Task

In the hosted Cloudroom service each Cloud thread gets its own VM, but a self-hosted Core on a single Proxmox Linux VM runs every thread as processes on that one VM.
The goal is to find (or extract) the backend interface the app uses to provision and talk to cloud sandboxes, and add a Docker Sandboxes (microVM) implementation next to the existing single-VM one, so each thread on the self-hosted VM gets its own isolated microVM like the hosted service.
The work includes investigating Docker Sandboxes on Linux and whether they can run inside a Proxmox VM (nested virtualization); a second Proxmox VM is available for testing.
